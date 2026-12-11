package io.mehdieidi.modriss.backend.api;

import io.mehdieidi.modriss.platform.export.application.ProjectArchiveService;
import io.mehdieidi.modriss.platform.export.application.ProjectTransferService;
import io.mehdieidi.modriss.platform.identity.domain.UserRecord;
import io.mehdieidi.modriss.platform.kernel.PlatformException;
import io.mehdieidi.modriss.platform.project.application.ProjectService;
import io.mehdieidi.modriss.platform.project.domain.ProjectMember;
import io.mehdieidi.modriss.platform.project.domain.ProjectRecord;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;

/** Provides authenticated project lifecycle and membership endpoints. */
@RestController
@RequestMapping("/api/projects")
public class ProjectController {

  private static final String ZIP = "application/zip";

  private final ProjectService projects;
  private final ProjectArchiveService archives;
  private final ProjectTransferService transfer;
  private final AuthSupport auth;

  public ProjectController(
      ProjectService projects,
      ProjectArchiveService archives,
      ProjectTransferService transfer,
      AuthSupport auth) {
    this.projects = projects;
    this.archives = archives;
    this.transfer = transfer;
    this.auth = auth;
  }

  /**
   * Lists projects accessible to the current user.
   *
   * @param token session token
   * @return accessible projects
   */
  @GetMapping
  List<ProjectRecord> list(@RequestHeader("X-Auth-Token") String token) {
    return projects.list(auth.user(token));
  }

  /**
   * Creates a project owned by the current user.
   *
   * @param token session token
   * @param request project details
   * @return created project
   */
  @PostMapping
  ProjectRecord create(
      @RequestHeader("X-Auth-Token") String token, @Valid @RequestBody SaveProjectRequest request) {
    return projects.create(auth.user(token), request.name(), request.description());
  }

  @PostMapping(path = "/import", consumes = ZIP)
  ProjectRecord importProject(
      @RequestHeader("X-Auth-Token") String token, HttpServletRequest request) throws IOException {
    UserRecord user = auth.user(token);
    if (request.getContentLengthLong() > ProjectTransferService.MAX_ZIP_BYTES) {
      throw new PlatformException(413, "The project exceeds the archive size limit.");
    }
    return transfer.importProject(user, request.getInputStream());
  }

  @GetMapping("/{id}/export")
  ResponseEntity<byte[]> exportProject(
      @RequestHeader("X-Auth-Token") String token, @PathVariable("id") String id) {
    UserRecord user = auth.user(token);
    ProjectRecord project = projects.get(user, id);
    return ResponseEntity.ok()
        .contentType(MediaType.parseMediaType(ZIP))
        .header(HttpHeaders.CONTENT_DISPOSITION, archiveDisposition(project))
        .header(HttpHeaders.CACHE_CONTROL, "no-store")
        .body(transfer.exportProject(user, id));
  }

  /**
   * Returns an accessible project by identifier.
   *
   * @param token session token
   * @param id project identifier
   * @return requested project
   */
  @GetMapping("/{id}")
  ProjectRecord get(@RequestHeader("X-Auth-Token") String token, @PathVariable("id") String id) {
    return projects.get(auth.user(token), id);
  }

  /**
   * Downloads the complete project repository and generated artifact files as a ZIP archive.
   *
   * @param token session token
   * @param id project identifier
   * @return ZIP download response
   */
  @GetMapping("/{id}/download")
  ResponseEntity<StreamingResponseBody> download(
      @RequestHeader("X-Auth-Token") String token, @PathVariable("id") String id) {
    UserRecord user = auth.user(token);
    ProjectRecord project = projects.get(user, id);
    StreamingResponseBody body = output -> archives.writeZip(user, id, output);
    return ResponseEntity.ok()
        .contentType(MediaType.parseMediaType(ZIP))
        .header(HttpHeaders.CONTENT_DISPOSITION, archiveDisposition(project))
        .body(body);
  }

  /**
   * Updates an existing project.
   *
   * @param token session token
   * @param id project identifier
   * @param request replacement project details
   * @return updated project
   */
  @PutMapping("/{id}")
  ProjectRecord update(
      @RequestHeader("X-Auth-Token") String token,
      @PathVariable("id") String id,
      @Valid @RequestBody SaveProjectRequest request) {
    return projects.update(
        auth.user(token), id, request.name(), request.description(), request.activeModelIds());
  }

  /**
   * Deletes a project.
   *
   * @param token session token
   * @param id project identifier
   */
  @DeleteMapping("/{id}")
  void delete(@RequestHeader("X-Auth-Token") String token, @PathVariable("id") String id) {
    projects.delete(auth.user(token), id);
  }

  /**
   * Lists project members.
   *
   * @param token session token
   * @param id project identifier
   * @return project members
   */
  @GetMapping("/{id}/members")
  List<ProjectMember> members(
      @RequestHeader("X-Auth-Token") String token, @PathVariable("id") String id) {
    return projects.members(auth.user(token), id);
  }

  /**
   * Invites a user to a project with the requested role.
   *
   * @param token session token
   * @param id project identifier
   * @param request invitee and role
   * @return created project membership
   */
  @PostMapping("/{id}/invite")
  ProjectMember invite(
      @RequestHeader("X-Auth-Token") String token,
      @PathVariable("id") String id,
      @Valid @RequestBody InviteRequest request) {
    UserRecord user = auth.user(token);
    return projects.invite(user, id, request.email(), request.role());
  }

  /**
   * Updates a member's project role.
   *
   * @param token session token
   * @param id project identifier
   * @param userId member user identifier
   * @param request replacement role
   * @return updated project membership
   */
  @PutMapping("/{id}/members/{userId}")
  ProjectMember updateMemberRole(
      @RequestHeader("X-Auth-Token") String token,
      @PathVariable("id") String id,
      @PathVariable("userId") String userId,
      @Valid @RequestBody UpdateMemberRoleRequest request) {
    return projects.updateMemberRole(auth.user(token), id, userId, request.role());
  }

  /**
   * Revokes a user's project membership.
   *
   * @param token session token
   * @param id project identifier
   * @param userId member user identifier
   */
  @DeleteMapping("/{id}/members/{userId}")
  void revoke(
      @RequestHeader("X-Auth-Token") String token,
      @PathVariable("id") String id,
      @PathVariable("userId") String userId) {
    projects.revoke(auth.user(token), id, userId);
  }

  /**
   * Creates a safe project archive filename.
   *
   * @param project project metadata
   * @return ZIP filename
   */
  private String downloadFileName(ProjectRecord project) {
    String name =
        project.name() == null || project.name().isBlank() ? project.id() : project.name();
    String safe = name.replaceAll("[^A-Za-z0-9._-]+", "-").replaceAll("^-+|-+$", "");
    return (safe.isBlank() ? "project" : safe) + ".zip";
  }

  private String archiveDisposition(ProjectRecord project) {
    return ContentDisposition.attachment()
        .filename(downloadFileName(project), StandardCharsets.UTF_8)
        .build()
        .toString();
  }

  /**
   * Project create or update payload.
   *
   * @param name project name
   * @param description project description
   * @param activeModelIds active model identifiers keyed by model level
   */
  public record SaveProjectRequest(
      @NotBlank String name, String description, Map<String, String> activeModelIds) {}

  /**
   * Project invitation payload.
   *
   * @param email invitee email
   * @param role requested membership role
   */
  public record InviteRequest(@NotBlank String email, @NotBlank String role) {}

  /**
   * Project member role update payload.
   *
   * @param role replacement role
   */
  public record UpdateMemberRoleRequest(@NotBlank String role) {}
}
