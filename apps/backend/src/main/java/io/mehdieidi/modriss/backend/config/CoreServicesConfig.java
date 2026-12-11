package io.mehdieidi.modriss.backend.config;

import io.mehdieidi.modriss.backend.upload.LocalUploadStorage;
import io.mehdieidi.modriss.backend.upload.UploadService;
import io.mehdieidi.modriss.backend.upload.UploadStorage;
import io.mehdieidi.modriss.platform.artifact.application.ArtifactService;
import io.mehdieidi.modriss.platform.assistant.turn.AssistantTurnStore;
import io.mehdieidi.modriss.platform.export.application.ProjectArchiveService;
import io.mehdieidi.modriss.platform.export.application.ProjectTransferService;
import io.mehdieidi.modriss.platform.identity.application.AuthService;
import io.mehdieidi.modriss.platform.kernel.ModelLevel;
import io.mehdieidi.modriss.platform.kernel.PlatformException;
import io.mehdieidi.modriss.platform.model.application.ModelLockService;
import io.mehdieidi.modriss.platform.model.application.ModelService;
import io.mehdieidi.modriss.platform.model.application.StoredViewLayoutService;
import io.mehdieidi.modriss.platform.modeling.config.ModelingConfigService;
import io.mehdieidi.modriss.platform.modeling.layout.LayoutService;
import io.mehdieidi.modriss.platform.modeling.metamodel.FileMetamodelResolver;
import io.mehdieidi.modriss.platform.modeling.metamodel.MetamodelResolver;
import io.mehdieidi.modriss.platform.modeling.methodology.ModelingProcessService;
import io.mehdieidi.modriss.platform.modeling.runtime.MdeRuntimeOptions;
import io.mehdieidi.modriss.platform.modeling.runtime.MdeRuntimePaths;
import io.mehdieidi.modriss.platform.project.application.ProjectService;
import io.mehdieidi.modriss.platform.storage.api.PlatformStore;
import io.mehdieidi.modriss.platform.storage.api.ProjectTransferStore;
import io.mehdieidi.modriss.platform.transformation.application.MdeJobService;
import io.mehdieidi.modriss.platform.transformation.application.TransformationService;
import io.mehdieidi.modriss.platform.transformation.synchronization.TransformationSynchronizationCoordinator;
import java.nio.file.Path;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import tools.jackson.databind.ObjectMapper;

/** Composes platform feature services and their storage-backed dependencies for the backend. */
@Configuration
@EnableConfigurationProperties(BackendProperties.class)
public class CoreServicesConfig {

  @Bean
  io.mehdieidi.modriss.platform.psm.PsmExtensionService psmExtensionService(
      PlatformStore store,
      ProjectService projects,
      ModelService models,
      ArtifactService artifacts,
      MetamodelResolver metamodels,
      @org.springframework.beans.factory.annotation.Value(
              "${modriss.psm.runner-image:modriss-backend:local}")
          String image) {
    return new io.mehdieidi.modriss.platform.psm.PsmExtensionService(
        store,
        projects,
        models,
        artifacts,
        metamodels,
        new io.mehdieidi.modriss.platform.psm.ContainerPsmExecutionRunner(
            store.objectMapper(), image, java.time.Duration.ofMinutes(3)));
  }

  /**
   * Creates the authentication service.
   *
   * @param store persistent store
   * @param properties session settings
   * @return authentication service
   */
  @Bean
  AuthService authService(PlatformStore store, BackendProperties properties) {
    return new AuthService(store, properties.sessionTtl());
  }

  /**
   * Exposes normalized MDE runtime options.
   *
   * @param properties backend configuration
   * @return MDE runtime options
   */
  @Bean
  MdeRuntimeOptions mdeRuntimeOptions(BackendProperties properties) {
    return properties.mdeRuntimeOptions();
  }

  /**
   * Creates the service that coordinates concurrent model access.
   *
   * @return model lock service
   */
  @Bean
  ModelLockService modelLockService() {
    return new ModelLockService();
  }

  /**
   * Resolves runtime workspace paths from configured options.
   *
   * @param options MDE runtime options
   * @return runtime path resolver
   */
  @Bean
  MdeRuntimePaths mdeRuntimePaths(MdeRuntimeOptions options) {
    return new MdeRuntimePaths(options);
  }

  /**
   * Creates and eagerly validates the file-backed metamodel resolver.
   *
   * @param paths runtime path resolver
   * @return metamodel resolver
   */
  @Bean
  MetamodelResolver metamodelResolver(MdeRuntimePaths paths) {
    FileMetamodelResolver resolver = new FileMetamodelResolver(paths);
    for (ModelLevel level : ModelLevel.values()) {
      resolver.resolve(level);
    }
    return resolver;
  }

  /**
   * Creates the project service.
   *
   * @param store persistent store
   * @param authService authentication service
   * @return project service
   */
  @Bean
  ProjectService projectService(PlatformStore store, AuthService authService) {
    return new ProjectService(store, authService);
  }

  @Bean
  ProjectArchiveService projectArchiveService(PlatformStore store, ProjectService projectService) {
    return new ProjectArchiveService(store, projectService);
  }

  @Bean
  ProjectTransferService projectTransferService(
      PlatformStore store, ProjectService projects, ProjectTransferStore transfer) {
    return new ProjectTransferService(store, projects, transfer);
  }

  /**
   * Creates the model lifecycle service.
   *
   * @param store persistent store
   * @param projectService project service
   * @param modelingConfigService modeling configuration service
   * @param mdeRuntimeOptions MDE runtime limits
   * @param mdeRuntimePaths MDE runtime paths
   * @param metamodelResolver metamodel resolver
   * @param modelLockService model concurrency coordinator
   * @return model service
   */
  @Bean
  ModelService modelService(
      PlatformStore store,
      ProjectService projectService,
      ModelingConfigService modelingConfigService,
      MdeRuntimeOptions mdeRuntimeOptions,
      MdeRuntimePaths mdeRuntimePaths,
      MetamodelResolver metamodelResolver,
      ModelLockService modelLockService,
      AssistantTurnStore assistantTurns) {
    ModelService models =
        new ModelService(
            store,
            projectService,
            modelingConfigService,
            mdeRuntimeOptions,
            mdeRuntimePaths,
            metamodelResolver,
            modelLockService);
    models.setMutationGuard(
        model -> {
          if (assistantTurns.activeForModel(model.id()).isPresent()) {
            throw new PlatformException(
                423,
                "The assistant is updating this model. Editing and saving are temporarily locked.");
          }
        });
    return models;
  }

  /**
   * Creates the generated-artifact service.
   *
   * @param store persistent store
   * @param projectService project service
   * @return artifact service
   */
  @Bean
  ArtifactService artifactService(PlatformStore store, ProjectService projectService) {
    return new ArtifactService(store, projectService);
  }

  /**
   * Creates the model transformation service.
   *
   * @param store persistent store
   * @param models model service
   * @param artifacts artifact service
   * @param mdeRuntimeOptions MDE runtime limits
   * @param mdeRuntimePaths MDE runtime paths
   * @param metamodelResolver metamodel resolver
   * @param modelLockService model concurrency coordinator
   * @return transformation service
   */
  @Bean
  TransformationService transformationService(
      PlatformStore store,
      ModelService models,
      ArtifactService artifacts,
      MdeRuntimeOptions mdeRuntimeOptions,
      MdeRuntimePaths mdeRuntimePaths,
      MetamodelResolver metamodelResolver,
      ModelLockService modelLockService) {
    return new TransformationService(
        store,
        models,
        artifacts,
        mdeRuntimeOptions,
        mdeRuntimePaths,
        metamodelResolver,
        modelLockService);
  }

  /** Creates the conflict-resolution facade over persisted synchronization sessions. */
  @Bean
  TransformationSynchronizationCoordinator transformationSynchronizationCoordinator(
      PlatformStore store, ModelService models) {
    return new TransformationSynchronizationCoordinator(store, models);
  }

  /**
   * Creates the asynchronous MDE job service.
   *
   * @param store persistent store
   * @param projects project service
   * @param models model service
   * @param transformations transformation service
   * @param mdeRuntimeOptions job runtime limits
   * @return MDE job service
   */
  @Bean
  MdeJobService mdeJobService(
      PlatformStore store,
      ProjectService projects,
      ModelService models,
      TransformationService transformations,
      MdeRuntimeOptions mdeRuntimeOptions) {
    return new MdeJobService(store, projects, models, transformations, mdeRuntimeOptions);
  }

  /**
   * Creates the stateless diagram layout service.
   *
   * @return layout service
   */
  @Bean
  LayoutService layoutService() {
    return new LayoutService();
  }

  /**
   * Creates the service that lays out and persists stored model views.
   *
   * @param models model service
   * @param layouts diagram layout service
   * @return stored-view layout service
   */
  @Bean
  StoredViewLayoutService storedViewLayoutService(ModelService models, LayoutService layouts) {
    return new StoredViewLayoutService(models, layouts);
  }

  /**
   * Creates the modeling palette and configuration service.
   *
   * @return modeling configuration service
   */
  @Bean
  ModelingConfigService modelingConfigService() {
    return new ModelingConfigService();
  }

  /**
   * Creates the modeling methodology process definition service.
   *
   * @return modeling process service
   */
  @Bean
  ModelingProcessService modelingProcessService() {
    return new ModelingProcessService();
  }

  @Bean
  LocalUploadStorage uploadStorage(BackendProperties properties, ObjectMapper mapper) {
    Path root = properties.upload().root();
    if (root == null) {
      root = properties.storageRoot().resolve("uploads");
    } else if (!root.isAbsolute()) {
      root = properties.storageRoot().resolve(root);
    }
    return new LocalUploadStorage(root, mapper);
  }

  @Bean
  UploadService uploadService(
      UploadStorage uploadStorage, BackendProperties properties, ObjectMapper mapper) {
    return new UploadService(uploadStorage, properties, mapper);
  }
}
