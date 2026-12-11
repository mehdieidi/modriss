package io.mehdieidi.modriss.platform.storage.postgres;

import io.mehdieidi.modriss.platform.kernel.ModelLevel;
import io.mehdieidi.modriss.platform.kernel.PlatformException;
import io.mehdieidi.modriss.platform.storage.api.ProjectTransferStore;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Project snapshot version 1. Table names, relationship scopes and write order are fixed here. */
public final class PostgresProjectTransferStore implements ProjectTransferStore {
  private static final String PROJECT = "project_id = (SELECT project_id FROM scope)";
  private static final String THREAD = "thread_id IN (SELECT id FROM owned_threads)";
  private static final String TURN = "turn_id IN (SELECT id FROM owned_turns)";
  private static final Set<String> ACTIVE = Set.of("QUEUED", "RUNNING");
  private static final String INTERRUPTED =
      "This operation was in progress when the project was exported.";

  private record FingerprintChange(String previous, String current) {}

  private enum Identity {
    SCOPED,
    TEXT_ID,
    SEQUENCE
  }

  private enum Table {
    PROJECT_ACTIVE_MODELS(PROJECT),
    MODELS(PROJECT, Identity.TEXT_ID),
    ARTIFACTS(PROJECT, Identity.TEXT_ID),
    ARTIFACT_FILES("artifact_id IN (SELECT id FROM artifacts WHERE " + PROJECT + ")"),
    PSM_EXTENSION_RECORDS(PROJECT),
    MODEL_SYNCHRONIZATION_RECORDS(PROJECT),
    MDE_JOBS(PROJECT, Identity.TEXT_ID),
    MDE_JOB_DIAGNOSTICS("job_id IN (SELECT id FROM mde_jobs WHERE " + PROJECT + ")"),
    TEST_ENVIRONMENT_JOBS(PROJECT, Identity.TEXT_ID),
    ASSISTANT_THREADS("id IN (SELECT id FROM owned_threads)", Identity.TEXT_ID),
    ASSISTANT_MESSAGES(THREAD, Identity.TEXT_ID),
    ASSISTANT_THREAD_SUMMARIES(THREAD),
    SPRING_AI_CHAT_MEMORY("conversation_id IN (SELECT id FROM owned_threads)"),
    ASSISTANT_TURNS("id IN (SELECT id FROM owned_turns)", Identity.TEXT_ID),
    ASSISTANT_ACTION_AUDITS(
        PROJECT
            + " AND actor_id = (SELECT user_id FROM scope) AND (turn_id IS NULL OR "
            + TURN
            + ")",
        Identity.TEXT_ID),
    ASSISTANT_SOURCE_UNITS(TURN, Identity.TEXT_ID),
    ASSISTANT_ELEMENT_PROVENANCE(TURN, Identity.SEQUENCE),
    ASSISTANT_PROVIDER_CALLS(TURN, Identity.SEQUENCE),
    ASSISTANT_TURN_EVENTS(TURN, Identity.SEQUENCE),
    ASSISTANT_CHECKPOINTS(TURN, Identity.SEQUENCE),
    ASSISTANT_TURN_CONTEXT_CACHE(TURN),
    ASSISTANT_SOURCE_BLUEPRINTS(TURN),
    ASSISTANT_WORKFLOWS(TURN),
    ASSISTANT_WORK_ITEMS(TURN, Identity.TEXT_ID),
    ASSISTANT_SOURCE_FACTS(TURN, Identity.TEXT_ID),
    ASSISTANT_VALIDATION_ATTEMPTS(TURN, Identity.SEQUENCE);

    final String key = name().toLowerCase(Locale.ROOT);
    final String scope;
    final Identity identity;

    Table(String scope) {
      this(scope, Identity.SCOPED);
    }

    Table(String scope, Identity identity) {
      this.scope = scope;
      this.identity = identity;
    }
  }

  private final JdbcTemplate jdbc;
  private final ObjectMapper mapper;
  private final TransactionTemplate readSnapshot;

  public PostgresProjectTransferStore(
      JdbcTemplate jdbc, PlatformTransactionManager transactions, ObjectMapper mapper) {
    this.jdbc = jdbc;
    this.mapper = mapper;
    readSnapshot = new TransactionTemplate(transactions);
    readSnapshot.setReadOnly(true);
    readSnapshot.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
  }

  @Override
  public ObjectNode snapshot(String projectId, String userId) {
    return readSnapshot.execute(
        status -> {
          ObjectNode snapshot = mapper.createObjectNode();
          var project =
              jdbc.query(
                  """
                  SELECT row_to_json(p)::text FROM projects p
                  WHERE id = ? AND (owner_user_id = ? OR EXISTS (
                    SELECT 1 FROM project_members WHERE project_id = p.id AND user_id = ?))
                  """,
                  (rs, row) -> mapper.readTree(rs.getString(1)),
                  projectId,
                  userId,
                  userId);
          if (project.isEmpty()) throw new PlatformException(404, "Project not found.");
          snapshot.set("project", project.get(0));
          ObjectNode tables = snapshot.putObject("records");
          var remainingBytes = new AtomicLong(MAX_SNAPSHOT_BYTES);
          for (Table table : Table.values()) {
            ArrayNode rows = tables.putArray(table.key);
            String sql =
                """
                WITH scope AS (SELECT ?::text AS project_id, ?::text AS user_id),
                owned_threads AS (SELECT t.id FROM assistant_threads t JOIN scope s
                  ON t.project_id = s.project_id AND t.user_id = s.user_id),
                owned_turns AS (SELECT t.id FROM assistant_turns t JOIN scope s
                  ON t.project_id = s.project_id AND t.user_id = s.user_id
                  WHERE t.thread_id IN (SELECT id FROM owned_threads))
                SELECT row_to_json(record)::text FROM %s record WHERE %s%s
                """
                    .formatted(
                        table.key,
                        table.scope,
                        table.identity == Identity.SEQUENCE ? " ORDER BY id" : "");
            jdbc.query(
                sql,
                statement -> {
                  statement.setFetchSize(64);
                  statement.setString(1, projectId);
                  statement.setString(2, userId);
                },
                rs -> {
                  byte[] bytes = rs.getBytes(1);
                  if (remainingBytes.addAndGet(-bytes.length) < 0) {
                    throw new PlatformException(413, "The project exceeds the archive size limit.");
                  }
                  rows.add(mapper.readTree(bytes));
                });
          }
          return snapshot;
        });
  }

  @Override
  public Map<String, RestoredThread> restore(String projectId, String userId, ObjectNode snapshot) {
    JsonNode metadata = snapshot.path("project");
    JsonNode tables = snapshot.path("records");
    if (!metadata.path("id").isTextual()
        || !tables.isObject()
        || tables.size() != Table.values().length) {
      throw invalidRecords();
    }
    Map<String, String> ids = new HashMap<>();
    Map<String, RestoredThread> threads = new HashMap<>();
    ids.put(metadata.path("id").asText(), projectId);
    for (Table table : Table.values()) {
      JsonNode rows = tables.path(table.key);
      if (!rows.isArray()) throw invalidRecords();
      Set<String> tableIds = new HashSet<>();
      for (JsonNode row : rows) {
        if (!row.isObject()) throw invalidRecords();
        if (table.identity == Identity.TEXT_ID) {
          JsonNode id = row.path("id");
          if (!id.isTextual() || id.asText().isBlank() || !tableIds.add(id.asText())) {
            throw invalidRecords();
          }
          String mappedId = mapped(ids, id.asText());
          if (table == Table.ASSISTANT_THREADS) {
            threads.put(
                id.asText(), new RestoredThread(mappedId, modelLevel(row.path("level").asText())));
          }
        }
      }
    }
    Map<String, FingerprintChange> fingerprints =
        rewriteModelLineage(tables.path(Table.MODELS.key), ids);
    try {
      jdbc.update(
          "UPDATE projects SET created_at = ?::timestamptz, updated_at = ?::timestamptz WHERE id ="
              + " ?",
          metadata.path("created_at").asText(),
          metadata.path("updated_at").asText(),
          projectId);
      for (Table table : Table.values()) {
        ArrayNode rows = (ArrayNode) tables.path(table.key);
        for (JsonNode value : rows) {
          rewrite(table, (ObjectNode) value, ids, fingerprints, projectId, userId);
        }
        insert(table, rows);
      }
    } catch (DataIntegrityViolationException ex) {
      throw invalidRecords();
    }
    return threads;
  }

  private static ModelLevel modelLevel(String level) {
    try {
      return ModelLevel.valueOf(level);
    } catch (IllegalArgumentException ex) {
      throw invalidRecords();
    }
  }

  private void insert(Table table, ArrayNode rows) {
    if (rows.isEmpty()) return;
    String sql =
        table.identity == Identity.SEQUENCE
            ? """
            INSERT INTO %1$s
            SELECT restored.*
            FROM jsonb_array_elements(?::jsonb) WITH ORDINALITY AS entry(value, position)
            CROSS JOIN LATERAL jsonb_populate_record(NULL::%1$s, entry.value ||
              jsonb_build_object('id', nextval(pg_get_serial_sequence('%1$s', 'id')))) restored
            ORDER BY entry.position
            """
                .formatted(table.key)
            : "INSERT INTO %1$s SELECT * FROM jsonb_populate_recordset(NULL::%1$s, ?::jsonb)"
                .formatted(table.key);
    jdbc.update(sql, mapper.writeValueAsString(rows));
  }

  private void rewrite(
      Table table,
      ObjectNode row,
      Map<String, String> ids,
      Map<String, FingerprintChange> fingerprints,
      String projectId,
      String userId) {
    if (table.scope.equals(PROJECT)
        || table == Table.ASSISTANT_THREADS
        || table == Table.ASSISTANT_TURNS
        || table == Table.ASSISTANT_ACTION_AUDITS) {
      row.put("project_id", projectId);
    }
    switch (table) {
      case MDE_JOBS, ASSISTANT_THREADS, ASSISTANT_TURNS -> row.put("user_id", userId);
      case ASSISTANT_ACTION_AUDITS -> row.put("actor_id", userId);
      default -> {}
    }
    if (table.identity == Identity.TEXT_ID) remap(row, ids, "id");
    remap(
        row,
        ids,
        "model_id",
        "artifact_id",
        "source_model_id",
        "result_model_id",
        "result_artifact_id",
        "job_id",
        "deployment_id",
        "active_model_id",
        "thread_id",
        "conversation_id",
        "turn_id",
        "parent_turn_id",
        "message_id",
        "source_unit_id",
        "current_work_item_id",
        "work_item_id");
    switch (table) {
      case ARTIFACTS -> {
        if (row.path("model_json") instanceof ObjectNode model) {
          rewriteLineage(model, ids, fingerprints);
          remap(model, ids, "sourcePimId");
        }
      }
      case ARTIFACT_FILES -> validatePath(row.path("path").asText());
      case PSM_EXTENSION_RECORDS -> {
        ObjectNode payload = object(row, "payload");
        String key = row.path("record_key").asText();
        if (!key.matches("(packages|branches)/[A-Za-z0-9_-]+\\.json")
            || !key.endsWith("/" + payload.path("id").asText() + ".json")) {
          throw invalidRecords();
        }
        payload.put("projectId", projectId);
        if (key.startsWith("packages/")) {
          payload.put("uploadedBy", userId);
        } else {
          payload.put("createdBy", userId);
          remap(payload, ids, "sourcePimId");
        }
      }
      case MODEL_SYNCHRONIZATION_RECORDS -> {
        ObjectNode payload = object(row, "payload");
        payload.put("projectId", projectId);
        remap(payload, ids, "sourceModelId", "targetModelId");
        String source = payload.path("sourceModelId").asText();
        updateFingerprint(payload, "sourceFingerprint", fingerprints.get(source));
        updateFingerprint(payload, "newSourceFingerprint", fingerprints.get(source));
        updateFingerprint(
            payload,
            "workingFingerprint",
            fingerprints.get(payload.path("targetModelId").asText()));
        for (String field :
            List.of("rawGeneratedModel", "pendingMergedWorking", "rawNewGenerated")) {
          if (payload.path(field) instanceof ObjectNode model)
            rewriteLineage(model, ids, fingerprints);
        }
        if ("BASELINE".equals(row.path("record_kind").asText())) {
          row.put("record_id", payload.path("direction").asText() + ":" + source);
        }
      }
      case MDE_JOBS -> {
        if (ACTIVE.contains(row.path("status").asText())) {
          row.put("status", "CANCELLED");
          row.put("finished_at", Instant.now().toString());
        }
      }
      case ASSISTANT_TURNS -> {
        row.putNull("worker_id").putNull("lease_until");
        if (ACTIVE.contains(row.path("state").asText())) {
          row.put("state", "CANCELLED");
          row.put("completed_at", Instant.now().toString());
          row.put("final_message", INTERRUPTED);
        }
      }
      case TEST_ENVIRONMENT_JOBS -> {
        ObjectNode document = object(row, "document");
        document.put("id", row.path("id").asText());
        document.put("projectId", projectId);
        document.put("imported", true);
        remap(document, ids, "artifactId", "deploymentId");
        if (row.path("snapshot") instanceof ObjectNode deployment) {
          remap(deployment, ids, "artifactId");
        }
        if (ACTIVE.contains(row.path("status").asText())) {
          row.put("status", "INTERRUPTED");
          document.put("status", "INTERRUPTED");
          document.put("error", INTERRUPTED);
        }
      }
      case ASSISTANT_MESSAGES -> rewriteReferences(row.path("metadata"), ids);
      case ASSISTANT_ACTION_AUDITS -> rewriteReferences(row.path("details"), ids);
      case ASSISTANT_TURN_EVENTS, ASSISTANT_WORK_ITEMS, ASSISTANT_SOURCE_FACTS ->
          rewriteReferences(row.path("payload"), ids);
      case ASSISTANT_WORKFLOWS -> rewriteReferences(row.path("plan"), ids);
      case ASSISTANT_TURN_CONTEXT_CACHE -> rewriteReferences(row.path("selected_source_ids"), ids);
      case ASSISTANT_SOURCE_BLUEPRINTS -> rewriteReferences(row.path("blueprint"), ids);
      default -> {}
    }
  }

  private Map<String, FingerprintChange> rewriteModelLineage(
      JsonNode models, Map<String, String> ids) {
    Map<String, FingerprintChange> fingerprints = new HashMap<>();
    // Transformations flow from CIM through PIM to PSM. Rebase hashes in that order.
    for (ModelLevel level : ModelLevel.values()) {
      for (JsonNode row : models) {
        if (!level.name().equals(row.path("level").asText())
            || !(row.path("model_json") instanceof ObjectNode model)
            || (!model.hasNonNull("sourceModelId")
                && !model.hasNonNull("transformedFromModelId"))) {
          continue;
        }
        String previous = fingerprint(model);
        rewriteLineage(model, ids, fingerprints);
        fingerprints.put(
            ids.get(row.path("id").asText()), new FingerprintChange(previous, fingerprint(model)));
      }
    }
    return fingerprints;
  }

  private static void rewriteLineage(
      ObjectNode model, Map<String, String> ids, Map<String, FingerprintChange> fingerprints) {
    remap(model, ids, "sourceModelId", "transformedFromModelId");
    updateFingerprint(
        model, "sourceModelHash", fingerprints.get(model.path("sourceModelId").asText()));
  }

  private static void updateFingerprint(ObjectNode object, String field, FingerprintChange change) {
    // A stale recorded fingerprint must stay stale after import.
    if (change != null && change.previous().equals(object.path(field).asText())) {
      object.put(field, change.current());
    }
  }

  private String fingerprint(JsonNode model) {
    try {
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(mapper.writeValueAsBytes(model));
      return HexFormat.of().formatHex(digest);
    } catch (NoSuchAlgorithmException ex) {
      throw new IllegalStateException("SHA-256 is unavailable.", ex);
    }
  }

  private void rewriteReferences(JsonNode node, Map<String, String> ids) {
    if (node instanceof ObjectNode object) {
      for (var field : object.properties()) {
        JsonNode value = field.getValue();
        if (value.isTextual() && ids.containsKey(value.asText())) {
          object.put(field.getKey(), ids.get(value.asText()));
        } else {
          rewriteReferences(value, ids);
        }
      }
    } else if (node instanceof ArrayNode array) {
      for (int i = 0; i < array.size(); i++) {
        JsonNode value = array.get(i);
        if (value.isTextual() && ids.containsKey(value.asText())) {
          array.set(i, mapper.getNodeFactory().stringNode(ids.get(value.asText())));
        } else {
          rewriteReferences(value, ids);
        }
      }
    }
  }

  private static ObjectNode object(ObjectNode row, String field) {
    if (row.path(field) instanceof ObjectNode object) return object;
    throw invalidRecords();
  }

  private static void remap(ObjectNode row, Map<String, String> ids, String... columns) {
    for (String column : columns) {
      JsonNode value = row.path(column);
      if (value.isTextual()) row.put(column, mapped(ids, value.asText()));
      else if (!value.isMissingNode() && !value.isNull()) throw invalidRecords();
    }
  }

  private static String mapped(Map<String, String> ids, String id) {
    return ids.computeIfAbsent(id, ignored -> UUID.randomUUID().toString());
  }

  private static void validatePath(String path) {
    if (path.contains("\\") || path.matches("^[A-Za-z]:.*")) throw invalidRecords();
    for (String part : path.split("/", -1)) {
      if (part.isBlank() || ".".equals(part) || "..".equals(part)) throw invalidRecords();
    }
  }

  private static PlatformException invalidRecords() {
    return new PlatformException(400, "The project ZIP contains incomplete or invalid records.");
  }
}
