package io.mehdieidi.modriss.platform.export.application;

import io.mehdieidi.modriss.platform.identity.domain.UserRecord;
import io.mehdieidi.modriss.platform.kernel.PlatformException;
import io.mehdieidi.modriss.platform.project.application.ProjectService;
import io.mehdieidi.modriss.platform.project.domain.ProjectRecord;
import io.mehdieidi.modriss.platform.storage.api.PlatformStore;
import io.mehdieidi.modriss.platform.storage.api.ProjectTransferStore;
import java.io.ByteArrayOutputStream;
import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.CRC32;
import java.util.zip.CheckedInputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.core.StreamWriteFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Exports saved project data and restores it into a new project for the importing account. */
public final class ProjectTransferService {
  public static final long MAX_ZIP_BYTES = 128L * 1024 * 1024;
  private static final String ENTRY = "modriss-project/snapshot.json";
  private static final int VERSION = 1;

  private final PlatformStore store;
  private final ProjectService projects;
  private final ProjectTransferStore transfer;

  public ProjectTransferService(
      PlatformStore store, ProjectService projects, ProjectTransferStore transfer) {
    this.store = store;
    this.projects = projects;
    this.transfer = transfer;
  }

  public byte[] exportProject(UserRecord user, String projectId) {
    ObjectNode snapshot = transfer.snapshot(projectId, user.id());
    snapshot.put("version", VERSION);
    var bytes = new ByteArrayOutputStream();
    try (var zip = new ZipOutputStream(bounded(bytes, MAX_ZIP_BYTES))) {
      zip.putNextEntry(new ZipEntry(ENTRY));
      store
          .objectMapper()
          .writer()
          .without(StreamWriteFeature.AUTO_CLOSE_TARGET)
          .writeValue(bounded(zip, ProjectTransferStore.MAX_SNAPSHOT_BYTES), snapshot);
      zip.closeEntry();
      zip.finish();
      return bytes.toByteArray();
    } catch (IOException ex) {
      throw new PlatformException(500, "Could not package project.", ex);
    }
  }

  public ProjectRecord importProject(UserRecord user, InputStream input) {
    ObjectNode snapshot = readArchive(input);
    JsonNode metadata = snapshot.path("project");
    if (!metadata.path("name").isTextual() || !metadata.path("description").isTextual()) {
      throw invalidArchive();
    }
    return store.inTransaction(
        () -> {
          ProjectRecord project =
              projects.create(
                  user, metadata.path("name").asText(), metadata.path("description").asText());
          transfer.restore(project.id(), user.id(), snapshot);
          return projects.get(user, project.id());
        });
  }

  private ObjectNode readArchive(InputStream input) {
    Path file;
    try {
      file = Files.createTempFile("modriss-project-", ".zip");
    } catch (IOException ex) {
      throw new PlatformException(500, "Could not prepare project import.", ex);
    }
    try {
      try (var output = bounded(Files.newOutputStream(file), MAX_ZIP_BYTES)) {
        input.transferTo(output);
      }
      try (var zip = new ZipFile(file.toFile())) {
        ZipEntry entry = zip.getEntry(ENTRY);
        if (zip.size() != 1 || entry == null || entry.isDirectory()) {
          throw invalidArchive();
        }
        if (entry.getSize() > ProjectTransferStore.MAX_SNAPSHOT_BYTES) {
          throw tooLarge();
        }
        try (var checked = new CheckedInputStream(zip.getInputStream(entry), new CRC32());
            var limited =
                new java.io.FilterInputStream(checked) {
                  private long remaining = ProjectTransferStore.MAX_SNAPSHOT_BYTES;

                  @Override
                  public int read(byte[] bytes, int offset, int length) throws IOException {
                    int count = in.read(bytes, offset, (int) Math.min(length, remaining + 1));
                    if (count > 0) {
                      remaining -= count;
                      if (remaining < 0) throw tooLarge();
                    }
                    return count;
                  }

                  @Override
                  public int read() throws IOException {
                    int value = in.read();
                    if (value >= 0 && --remaining < 0) throw tooLarge();
                    return value;
                  }
                }) {
          JsonNode parsed =
              store
                  .objectMapper()
                  .reader()
                  .with(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                  .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                  .readTree(limited);
          if (checked.getChecksum().getValue() != entry.getCrc()
              || !(parsed instanceof ObjectNode snapshot)
              || !snapshot.path("version").isIntegralNumber()) {
            throw invalidArchive();
          }
          if (!snapshot.path("version").canConvertToInt()
              || snapshot.path("version").asInt() != VERSION) {
            throw new PlatformException(
                400, "This project ZIP uses an unsupported archive version.");
          }
          return snapshot;
        }
      }
    } catch (IOException | tools.jackson.core.JacksonException ex) {
      throw invalidArchive();
    } finally {
      try {
        Files.deleteIfExists(file);
      } catch (IOException ex) {
        file.toFile().deleteOnExit();
      }
    }
  }

  private static OutputStream bounded(OutputStream output, long limit) {
    return new FilterOutputStream(output) {
      private long remaining = limit;

      @Override
      public void write(int value) throws IOException {
        if (--remaining < 0) throw tooLarge();
        out.write(value);
      }

      @Override
      public void write(byte[] bytes, int offset, int length) throws IOException {
        remaining -= length;
        if (remaining < 0) throw tooLarge();
        out.write(bytes, offset, length);
      }
    };
  }

  private static PlatformException invalidArchive() {
    return new PlatformException(
        400, "Choose a valid MODRISS project ZIP exported from the File menu.");
  }

  private static PlatformException tooLarge() {
    return new PlatformException(413, "The project exceeds the archive size limit.");
  }
}
