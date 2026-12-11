package io.mehdieidi.modriss.backend.api;

import static org.assertj.core.api.Assertions.assertThat;

import io.mehdieidi.modriss.backend.support.BackendPostgresTestContainer;
import io.mehdieidi.modriss.backend.upload.UploadScope;
import io.mehdieidi.modriss.backend.upload.UploadStorage;
import io.mehdieidi.modriss.platform.identity.application.AuthService;
import io.mehdieidi.modriss.platform.kernel.ModelLevel;
import io.mehdieidi.modriss.platform.storage.api.PlatformStore;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.resttestclient.TestRestTemplate;
import org.springframework.boot.resttestclient.autoconfigure.AutoConfigureTestRestTemplate;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Testcontainers;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@AutoConfigureTestRestTemplate
@ActiveProfiles("test")
@Testcontainers(disabledWithoutDocker = true)
class ProjectTransferApiTest {
  private static final String ZIP_ENTRY = "modriss-project/snapshot.json";

  @TempDir static Path uploadRoot;

  @DynamicPropertySource
  static void registerPostgres(DynamicPropertyRegistry registry) {
    BackendPostgresTestContainer.registerDataSourceProperties(registry);
    registry.add("modriss.upload.root", () -> uploadRoot.toString());
  }

  @LocalServerPort private int port;
  @Autowired private TestRestTemplate http;
  @Autowired private JdbcTemplate jdbc;
  @Autowired private AuthService auth;
  @Autowired private PlatformStore store;
  @Autowired private UploadStorage uploads;

  @Test
  void restoresProjectDataUnderAnotherAccountAndKeepsTheCopyEditable() throws Exception {
    String source = guest();
    String destination = guest();
    String sourceUser = auth.requireUser(source).id();
    String destinationUser = auth.requireUser(destination).id();
    String project = createProject(source);
    String model = createModel(source, project);
    seedProject(project, sourceUser, destinationUser, model);
    byte[] attachment = "saved requirements π".getBytes(StandardCharsets.UTF_8);
    var file =
        uploads.store(
            new UploadScope(sourceUser, project, ModelLevel.CIM, "transfer-thread"),
            "requirements.md",
            "text/markdown",
            attachment);

    assertThat(export(destination, project).getStatusCode()).isEqualTo(HttpStatus.FORBIDDEN);
    ResponseEntity<byte[]> export = export(source, project);
    assertThat(export.getStatusCode()).isEqualTo(HttpStatus.OK);
    assertThat(export.getHeaders().getContentDisposition().getFilename()).isEqualTo("Transfer.zip");
    ObjectNode before = snapshot(export.getBody());
    assertThat(before.path("records").path("assistant_threads").size()).isEqualTo(1);

    ResponseEntity<JsonNode> imported = importZip(destination, export.getBody());
    assertThat(imported.getStatusCode()).isEqualTo(HttpStatus.OK);
    JsonNode copy = imported.getBody();
    String importedProject = copy.path("id").asText();
    String importedModel = copy.path("activeModelIds").path("cim").asText();
    assertThat(importedProject).isNotEqualTo(project);
    assertThat(importedModel).isNotBlank().isNotEqualTo(model);
    assertThat(copy.path("ownerUserId").asText()).isEqualTo(destinationUser);
    assertThat(copy.path("members").size()).isEqualTo(1);
    assertThat(copy.path("description").asText()).isEqualTo("Transfer test");
    ObjectNode saved = snapshot(export(destination, importedProject).getBody());
    JsonNode records = saved.path("records");
    JsonNode cim = record(saved, "models", "level", "CIM");
    JsonNode pim = record(saved, "models", "level", "PIM");
    assertThat(cim.path("source_xmi").asText()).isEqualTo("\\x000102");
    assertThat(pim.path("model_json").path("sourceModelId").asText()).isEqualTo(importedModel);
    assertThat(pim.path("model_json").path("transformedFromModelId").asText())
        .isEqualTo(importedModel);
    assertThat(
            request(source, "/projects/" + importedProject, HttpMethod.GET, null, JsonNode.class)
                .getStatusCode())
        .isEqualTo(HttpStatus.FORBIDDEN);

    JsonNode previousModel =
        request(source, "/cim/" + model, HttpMethod.GET, null, JsonNode.class).getBody();
    JsonNode newModel =
        request(destination, "/cim/" + importedModel, HttpMethod.GET, null, JsonNode.class)
            .getBody();
    assertThat(newModel.path("modelJson")).isEqualTo(previousModel.path("modelJson"));
    assertThat(newModel.path("revision").asLong()).isEqualTo(7);
    assertThat(
            request(
                    destination,
                    "/cim/" + importedModel,
                    HttpMethod.PUT,
                    Map.of(
                        "name",
                        "Continued model",
                        "model",
                        newModel.path("modelJson"),
                        "expectedRevision",
                        7),
                    JsonNode.class)
                .getStatusCode())
        .isEqualTo(HttpStatus.OK);
    assertThat(
            request(source, "/cim/" + model, HttpMethod.GET, null, JsonNode.class)
                .getBody()
                .path("revision")
                .asLong())
        .isEqualTo(7);

    assertThat(records.path("artifact_files").path(0).path("content").asText())
        .isEqualTo("saved π");
    String artifact = records.path("artifacts").path(0).path("id").asText();
    assertThat(artifact).isNotEqualTo("transfer-artifact");
    assertThat(records.path("artifacts").path(0).path("model_json").path("sourceModelId"))
        .isEqualTo(pim.path("id"));
    assertThat(records.path("artifact_files").path(0).path("artifact_id").asText())
        .isEqualTo(artifact);
    assertThat(records.path("mde_jobs").path(0).path("source_model_id").asText())
        .isEqualTo(importedModel);
    assertThat(records.path("mde_jobs").path(0).path("result_artifact_id").asText())
        .isEqualTo(artifact);
    assertThat(records.path("mde_job_diagnostics").path(0).path("diagnostic").asText())
        .isEqualTo("saved diagnostic");
    assertThat(
            record(saved, "model_synchronization_records", "record_kind", "BASELINE")
                .path("record_id")
                .asText())
        .isEqualTo("CIM_TO_PIM:" + importedModel);
    JsonNode session =
        record(saved, "model_synchronization_records", "record_kind", "SESSION").path("payload");
    assertThat(session.path("targetModelId")).isEqualTo(pim.path("id"));
    assertThat(session.path("workingFingerprint").asText())
        .isEqualTo(fingerprint(pim.path("model_json")));
    assertThat(session.path("pendingMergedWorking").path("sourceModelId").asText())
        .isEqualTo(importedModel);
    assertThat(session.path("newSourceFingerprint").asText()).isEqualTo("stale");
    assertThat(records.path("psm_extension_records").path(0).path("payload").path("ecore").asText())
        .isEqualTo("AAEC");

    JsonNode deployment = records.path("test_environment_jobs").path(0);
    assertThat(deployment.path("status").asText()).isEqualTo("INTERRUPTED");
    assertThat(deployment.path("snapshot").path("files").path("README.md").asText())
        .isEqualTo("saved π");
    assertThat(deployment.path("document").path("imported").asBoolean()).isTrue();
    assertThat(deployment.path("document").path("artifactId").asText()).isEqualTo(artifact);

    JsonNode thread = records.path("assistant_threads").path(0);
    JsonNode turn = records.path("assistant_turns").path(0);
    assertThat(thread.path("active_model_id").asText()).isEqualTo(importedModel);
    assertThat(thread.path("user_id").asText()).isEqualTo(destinationUser);
    var importedScope =
        new UploadScope(
            destinationUser, importedProject, ModelLevel.CIM, thread.path("id").asText());
    var restoredFile = uploads.find(importedScope, file.id()).orElseThrow();
    assertThat(restoredFile.originalFileName()).isEqualTo("requirements.md");
    assertThat(restoredFile.uploadedAt()).isEqualTo(file.uploadedAt());
    assertThat(uploads.read(restoredFile)).isEqualTo(attachment);
    assertThat(saved.path("assistantUploads").size()).isEqualTo(1);
    assertThat(turn.path("thread_id")).isEqualTo(thread.path("id"));
    assertThat(turn.path("state").asText()).isEqualTo("CANCELLED");
    assertThat(records.path("assistant_messages").path(0).path("content").asText())
        .isEqualTo("saved conversation");
    assertThat(records.path("assistant_checkpoints").path(0).path("model_id").asText())
        .isEqualTo(importedModel);
    assertThat(records.path("assistant_turn_events").path(0).path("sequence").asInt()).isEqualTo(1);
    assertThat(records.path("assistant_turn_events").path(0).path("id"))
        .isNotEqualTo(before.path("records").path("assistant_turn_events").path(0).path("id"));

    ResponseEntity<JsonNode> second = importZip(destination, export.getBody());
    assertThat(second.getStatusCode()).isEqualTo(HttpStatus.OK);
    assertThat(second.getBody().path("id").asText()).isNotIn(project, importedProject);

    ArrayNode sourceFiles = (ArrayNode) before.path("assistantUploads");
    sourceFiles.add(sourceFiles.path(0));
    assertThat(importZip(destination, archive(before)).getStatusCode())
        .isEqualTo(HttpStatus.BAD_REQUEST);
    assertThat(
            request(destination, "/projects", HttpMethod.GET, null, JsonNode.class)
                .getBody()
                .size())
        .isEqualTo(2);
    try (var paths = Files.walk(uploadRoot.resolve(destinationUser))) {
      assertThat(
              paths.filter(path -> path.getFileName().toString().equals("metadata.json")).count())
          .isEqualTo(2);
    }
  }

  @Test
  void rejectsBrokenArchivesAndRollsBackAnImportThatFailsAfterCreatingTheProject()
      throws Exception {
    String token = guest();
    String project = createProject(token);
    String model = createModel(token, project);
    byte[] valid = export(token, project).getBody();
    ObjectNode document = snapshot(valid);
    assertThat(importZip(token, new byte[] {1, 2, 3}).getStatusCode())
        .isEqualTo(HttpStatus.BAD_REQUEST);
    assertThat(importZip(token, Arrays.copyOf(valid, valid.length - 12)).getStatusCode())
        .isEqualTo(HttpStatus.BAD_REQUEST);
    document.put("version", 999);
    assertThat(importZip(token, archive(document)).getStatusCode())
        .isEqualTo(HttpStatus.BAD_REQUEST);
    document.put("version", 1);
    ((ObjectNode) document.path("records").path("models").path(0)).put("revision", 0);
    assertThat(importZip(token, archive(document)).getStatusCode())
        .isEqualTo(HttpStatus.BAD_REQUEST);
    JsonNode visible = request(token, "/projects", HttpMethod.GET, null, JsonNode.class).getBody();
    assertThat(visible.size()).isEqualTo(1);
    assertThat(visible.path(0).path("id").asText()).isEqualTo(project);
    assertThat(
            request(token, "/cim/" + model, HttpMethod.GET, null, JsonNode.class).getStatusCode())
        .isEqualTo(HttpStatus.OK);
  }

  private void seedProject(String project, String user, String otherUser, String model)
      throws Exception {
    ObjectNode pim =
        store
            .objectMapper()
            .createObjectNode()
            .put("name", "Generated PIM")
            .put("eClass", "PIMModel")
            .put("sourceModelId", model)
            .put("transformedFromModelId", model);
    String pimJson = store.objectMapper().writeValueAsString(pim);
    jdbc.update(
        """
INSERT INTO models(id, project_id, level, name, model_json, revision, created_at, updated_at)
VALUES ('transfer-pim', ?, 'PIM', 'Generated PIM', ?::jsonb, 1, now(), now())
""",
        project,
        pimJson);
    String storedPimJson =
        jdbc.queryForObject(
            "SELECT model_json::text FROM models WHERE id = 'transfer-pim'", String.class);
    String workingFingerprint = fingerprint(store.objectMapper().readTree(storedPimJson));
    store.inTransaction(
        () -> {
          jdbc.update(
              "UPDATE models SET revision = 7, source_xmi = decode('000102', 'hex') WHERE id = ?",
              model);
          jdbc.update(
              "INSERT INTO project_active_models VALUES (?, 'cim', ?) ON CONFLICT DO NOTHING",
              project,
              model);
          jdbc.update(
              """
INSERT INTO artifacts VALUES ('transfer-artifact', ?, 'Files', '{"sourceModelId":"transfer-pim"}',
  now(), now())
""",
              project);
          jdbc.update(
              "INSERT INTO artifact_files VALUES ('transfer-artifact', 'README.md', 'saved π')");
          jdbc.update(
              """
              INSERT INTO psm_extension_records(project_id, record_key, payload)
              VALUES (?, 'packages/platform.json', jsonb_build_object(
                'id', 'platform', 'ecore', 'AAEC', 'projectId', ?::text, 'uploadedBy', ?::text))
              """,
              project,
              project,
              user);
          jdbc.update(
              """
              INSERT INTO model_synchronization_records(project_id, record_kind, record_id, payload)
              VALUES (?, 'BASELINE', ?, jsonb_build_object('projectId', ?::text,
                'direction', 'CIM_TO_PIM', 'sourceModelId', ?::text, 'rawGeneratedXmi', 'AAEC'))
              """,
              project,
              "CIM_TO_PIM:" + model,
              project,
              model);
          jdbc.update(
              """
              INSERT INTO model_synchronization_records(project_id, record_kind, record_id, payload)
              VALUES (?, 'SESSION', 'transfer-session', jsonb_build_object('projectId', ?::text,
                'sourceModelId', ?::text, 'targetModelId', 'transfer-pim', 'workingFingerprint',
                ?::text, 'newSourceFingerprint', 'stale', 'pendingMergedWorking', ?::jsonb))
              """,
              project,
              project,
              model,
              workingFingerprint,
              pimJson);
          jdbc.update(
              """
INSERT INTO mde_jobs(id, project_id, user_id, source_model_id, source_level, source_revision,
  source_model_hash, operation, status, progress_percent, result_artifact_id, created_at)
VALUES ('transfer-job', ?, ?, ?, 'CIM', 7, 'hash', 'CIM_TO_PIM', 'SUCCEEDED',
  100, 'transfer-artifact', now())
""",
              project,
              user,
              model);
          jdbc.update(
              "INSERT INTO mde_job_diagnostics VALUES ('transfer-job', 0, 'saved diagnostic')");
          jdbc.update(
              """
INSERT INTO test_environment_jobs(id, project_id, kind, status, deployment_id, document, snapshot)
VALUES ('transfer-test', ?, 'DEPLOY', 'RUNNING', 'transfer-test',
  '{"id":"transfer-test","artifactId":"transfer-artifact","status":"RUNNING"}',
  '{"artifactId":"transfer-artifact","files":{"README.md":"saved π"}}')
""",
              project);
          jdbc.update(
              """
INSERT INTO assistant_threads(id, user_id, project_id, level, active_model_id, title, created_at, updated_at)
VALUES ('transfer-thread', ?, ?, 'CIM', ?, 'Conversation', now(), now()),
  ('private-transfer-thread', ?, ?, 'CIM', ?, 'Private conversation', now(), now())
""",
              user,
              project,
              model,
              otherUser,
              project,
              model);
          jdbc.update(
              """
              INSERT INTO assistant_messages(id, thread_id, role, content, created_at)
              VALUES ('transfer-message', 'transfer-thread', 'USER', 'saved conversation', now())
              """);
          jdbc.update(
              """
              INSERT INTO assistant_turns(id, thread_id, user_id, project_id, level, model_id,
                idempotency_key, message, state, accepted_at, deadline_at, lease_until)
              VALUES ('transfer-turn', 'transfer-thread', ?, ?, 'CIM', ?, 'message-key', 'question',
                'RUNNING', now(), now() + interval '1 day', now() + interval '1 day')
              """,
              user,
              project,
              model);
          jdbc.update(
              """
              INSERT INTO assistant_turn_events(turn_id, sequence, type, occurred_at)
              VALUES ('transfer-turn', 1, 'turn.started', now())
              """);
          jdbc.update(
              """
INSERT INTO assistant_checkpoints(turn_id, model_id, revision, created_at, idempotency_key, ordinal)
VALUES ('transfer-turn', ?, 7, now(), 'checkpoint-key', 1)
""",
              model);
          return null;
        });
  }

  private JsonNode record(JsonNode archive, String table, String column, String value) {
    for (JsonNode row : archive.path("records").path(table)) {
      if (value.equals(row.path(column).asText())) return row;
    }
    throw new AssertionError("Missing " + table + " record with " + column + " = " + value);
  }

  private String fingerprint(JsonNode content) throws Exception {
    byte[] digest =
        MessageDigest.getInstance("SHA-256")
            .digest(store.objectMapper().writeValueAsBytes(content));
    return HexFormat.of().formatHex(digest);
  }

  private String guest() {
    return http.postForEntity(url("/auth/guest"), Map.of(), JsonNode.class)
        .getBody()
        .path("token")
        .asText();
  }

  private String createProject(String token) {
    return request(
            token,
            "/projects",
            HttpMethod.POST,
            Map.of("name", "Transfer", "description", "Transfer test"),
            JsonNode.class)
        .getBody()
        .path("id")
        .asText();
  }

  private String createModel(String token, String projectId) {
    return request(
            token,
            "/cim",
            HttpMethod.POST,
            Map.of(
                "projectId",
                projectId,
                "name",
                "Saved model",
                "model",
                Map.of("eClass", "CIMModel", "name", "Saved model")),
            JsonNode.class)
        .getBody()
        .path("id")
        .asText();
  }

  private ResponseEntity<byte[]> export(String token, String project) {
    return request(token, "/projects/" + project + "/export", HttpMethod.GET, null, byte[].class);
  }

  private ResponseEntity<JsonNode> importZip(String token, byte[] bytes) {
    HttpHeaders headers = headers(token);
    headers.setContentType(MediaType.parseMediaType("application/zip"));
    return http.exchange(
        url("/projects/import"), HttpMethod.POST, new HttpEntity<>(bytes, headers), JsonNode.class);
  }

  private <T> ResponseEntity<T> request(
      String token, String path, HttpMethod method, Object body, Class<T> type) {
    return http.exchange(url(path), method, new HttpEntity<>(body, headers(token)), type);
  }

  private HttpHeaders headers(String token) {
    HttpHeaders headers = new HttpHeaders();
    headers.set("X-Auth-Token", token);
    return headers;
  }

  private String url(String path) {
    return "http://localhost:" + port + "/api" + path;
  }

  private ObjectNode snapshot(byte[] archive) throws Exception {
    try (ZipInputStream zip = new ZipInputStream(new ByteArrayInputStream(archive))) {
      assertThat(zip.getNextEntry().getName()).isEqualTo(ZIP_ENTRY);
      return (ObjectNode) store.objectMapper().readTree(zip);
    }
  }

  private byte[] archive(JsonNode document) throws Exception {
    var bytes = new ByteArrayOutputStream();
    try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
      zip.putNextEntry(new ZipEntry(ZIP_ENTRY));
      zip.write(store.objectMapper().writeValueAsBytes(document));
    }
    return bytes.toByteArray();
  }
}
