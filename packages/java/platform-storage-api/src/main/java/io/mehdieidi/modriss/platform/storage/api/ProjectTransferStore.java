package io.mehdieidi.modriss.platform.storage.api;

import io.mehdieidi.modriss.platform.kernel.ModelLevel;
import java.util.Map;
import tools.jackson.databind.node.ObjectNode;

/** Storage for a versioned snapshot of project data across the platform features. */
public interface ProjectTransferStore {
  long MAX_SNAPSHOT_BYTES = 256L * 1024 * 1024;

  ObjectNode snapshot(String projectId, String userId);

  /**
   * Restores project data within the transaction that creates the destination project. Returns the
   * restored assistant threads keyed by their source IDs.
   */
  Map<String, RestoredThread> restore(String projectId, String userId, ObjectNode snapshot);

  record RestoredThread(String id, ModelLevel level) {}
}
