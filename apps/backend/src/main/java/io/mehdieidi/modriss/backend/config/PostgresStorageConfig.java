package io.mehdieidi.modriss.backend.config;

import io.mehdieidi.modriss.backend.upload.LocalUploadStorage;
import io.mehdieidi.modriss.backend.upload.ProjectTransferUploadStore;
import io.mehdieidi.modriss.backend.upload.UploadService;
import io.mehdieidi.modriss.platform.storage.api.PlatformStore;
import io.mehdieidi.modriss.platform.storage.api.ProjectTransferStore;
import io.mehdieidi.modriss.platform.storage.postgres.PostgresPlatformStore;
import io.mehdieidi.modriss.platform.storage.postgres.PostgresProjectTransferStore;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** Wires the production PostgreSQL persistence adapter. */
@Configuration
public class PostgresStorageConfig {

  @Bean
  PlatformStore platformStore(
      JdbcTemplate jdbcTemplate, PlatformTransactionManager transactionManager) {
    return new PostgresPlatformStore(jdbcTemplate, new TransactionTemplate(transactionManager));
  }

  @Bean
  ProjectTransferStore projectTransferStore(
      JdbcTemplate jdbc,
      PlatformTransactionManager transactions,
      PlatformStore store,
      LocalUploadStorage uploads,
      UploadService uploadService) {
    return new ProjectTransferUploadStore(
        new PostgresProjectTransferStore(jdbc, transactions, store.objectMapper()),
        uploads,
        uploadService,
        store.objectMapper());
  }
}
