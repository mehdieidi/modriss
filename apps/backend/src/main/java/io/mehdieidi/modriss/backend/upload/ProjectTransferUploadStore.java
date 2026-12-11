package io.mehdieidi.modriss.backend.upload;

import io.mehdieidi.modriss.platform.kernel.ModelLevel;
import io.mehdieidi.modriss.platform.kernel.PlatformException;
import io.mehdieidi.modriss.platform.storage.api.ProjectTransferStore;
import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Map;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/** Adds saved assistant uploads to the project snapshot using their thread ownership scopes. */
public final class ProjectTransferUploadStore implements ProjectTransferStore {
  private static final Logger log = LoggerFactory.getLogger(ProjectTransferUploadStore.class);

  private final ProjectTransferStore projects;
  private final LocalUploadStorage uploads;
  private final UploadService uploadService;
  private final ObjectMapper mapper;

  public ProjectTransferUploadStore(
      ProjectTransferStore projects,
      LocalUploadStorage uploads,
      UploadService uploadService,
      ObjectMapper mapper) {
    this.projects = projects;
    this.uploads = uploads;
    this.uploadService = uploadService;
    this.mapper = mapper;
  }

  @Override
  public ObjectNode snapshot(String projectId, String userId) {
    ObjectNode snapshot = projects.snapshot(projectId, userId);
    var attachments = snapshot.putArray("assistantUploads");
    try {
      for (JsonNode thread : snapshot.path("records").path("assistant_threads")) {
        var scope =
            new UploadScope(
                userId,
                projectId,
                ModelLevel.valueOf(thread.path("level").asText()),
                thread.path("id").asText());
        for (UploadedFileRecord file : uploads.listRecent(scope, Integer.MAX_VALUE)) {
          attachments.add(
              mapper.valueToTree(
                  new Attachment(
                      scope.sessionId(),
                      file.id(),
                      file.originalFileName(),
                      file.contentType(),
                      file.uploadedAt(),
                      uploads.read(file))));
        }
      }
      return snapshot;
    } catch (IOException ex) {
      throw new PlatformException(500, "Could not read the project's saved attachments.", ex);
    }
  }

  @Override
  public Map<String, RestoredThread> restore(String projectId, String userId, ObjectNode snapshot) {
    JsonNode attachments = snapshot.path("assistantUploads");
    if (!attachments.isArray()) throw invalidAttachment();
    Map<String, RestoredThread> threads = projects.restore(projectId, userId, snapshot);
    if (attachments.isEmpty()) return threads;
    var created = new ArrayList<UploadedFileRecord>();
    TransactionSynchronizationManager.registerSynchronization(
        new TransactionSynchronization() {
          @Override
          public void afterCompletion(int status) {
            if (status == STATUS_COMMITTED) return;
            for (UploadedFileRecord file : created) {
              try {
                uploads.removeRestoredUpload(file);
              } catch (IOException ex) {
                log.warn("Could not remove a rolled-back project attachment {}", file.id(), ex);
              }
            }
          }
        });
    var seen = new HashSet<String>();
    for (JsonNode value : attachments) {
      Attachment file = readAttachment(value);
      RestoredThread thread = threads.get(file.threadId());
      if (thread == null || !seen.add(thread.id() + ":" + file.id())) throw invalidAttachment();
      var scope = new UploadScope(userId, projectId, thread.level(), thread.id());
      try {
        created.add(
            uploads.restore(
                scope,
                file.id(),
                file.name(),
                file.contentType(),
                file.uploadedAt(),
                file.content()));
      } catch (IOException ex) {
        throw new PlatformException(503, "Could not restore the project's saved attachments.", ex);
      }
    }
    return threads;
  }

  private Attachment readAttachment(JsonNode value) {
    try {
      Attachment file = mapper.treeToValue(value, Attachment.class);
      if (file != null
          && file.id() != null
          && UUID.fromString(file.id()).toString().equals(file.id())
          && file.threadId() != null
          && file.name() != null
          && file.name().matches("[A-Za-z0-9._ -]{1,120}")
          && file.contentType() != null
          && file.uploadedAt() != null
          && file.content() != null) {
        uploadService.validateAttachment(file.name(), file.content());
        return file;
      }
    } catch (IllegalArgumentException | JacksonException | PlatformException ex) {
      throw invalidAttachment();
    }
    throw invalidAttachment();
  }

  private static PlatformException invalidAttachment() {
    return new PlatformException(400, "The project ZIP contains an invalid assistant attachment.");
  }

  private record Attachment(
      String threadId,
      String id,
      String name,
      String contentType,
      Instant uploadedAt,
      byte[] content) {}
}
