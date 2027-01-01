import fetch, { RequestInit, Response } from "node-fetch";
import fs, { writeFile } from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { promisify } from "util";
import { ObjectId } from "mongodb";
import sha1 from "sha1";
import Hash from "@reactory/server-core/utils/hash";
import Reactory from "@reactorynet/reactory-core";
import ApiError, { InsufficientPermissions } from "@reactory/server-core/exceptions";
import ReactoryFileModel from "@reactory/server-modules/reactory-core/models/CoreFile";
import logger from "@reactory/server-core/logging";
import { template } from "lodash";
import { roles } from "@reactory/server-core/authentication/decorators";
import safeUrl, { safeCDNUrl } from '@reactory/server-core/utils/url/safeUrl';
import { WorkspaceError, parseWorkspaceFile, resolveFolderPath } from './ReactoryWorkspaceService/workspaceFile';
import { resolveWorkspaceContentPath } from './ReactoryWorkspaceService/workspaceContent';
import { appendCdnAssetToken } from '@reactory/server-core/utils/url/assetTokenUrl';
import { fileAclGrantsUser } from './FileAccessControl';
const { APP_DATA_ROOT, CDN_ROOT } = process.env;

// One shared collator: `localeCompare` with an options object builds a new
// collator on every comparison, which is ~30x slower on large directories.
const NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/**
 * Natural, case-insensitive name order. The code-unit tie-break gives names the
 * collator treats as equal (`README.md` / `readme.md`) a fixed order instead of
 * the filesystem's enumeration order.
 */
const compareNames = (a: string, b: string): number =>
  NAME_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

const writeFilePromise = promisify(writeFile);

/** Upper bound on content size accepted by readFileContent / writeFileContent. */
const MAX_EDITABLE_BYTES = 2 * 1024 * 1024; // 2 MB

const getExtension = (filename: string) => {
  return filename.split(".").pop();
};

interface IFileDownloadResult {
  savedAs: string;
  original?: string;
  mimetype?: string;
  success?: boolean;
  error?: string;
  size?: number;
}

/**
 * Where a `<File />` operation may point.
 *
 * - `server`: rooted at APP_DATA_ROOT. ADMIN/DEVELOPER only.
 * - `user`: rooted at the caller's home folder.
 * - `workspace`: confined to the folders a `.code-workspace` file lists, which
 *   is what lets a workspace folder *outside* the caller's home be previewed and
 *   edited (WP-02, finding F3). The workspace file itself must be one the caller
 *   may reach — see `ReactoryWorkspaceService/workspaceContent.ts`.
 */
export type ReactoryFileContentScope = "server" | "user" | "workspace";

/**
 * Turn a `WorkspaceError` from the path-scope guards into the `ApiError` the
 * resolvers already map onto `ReactoryFileError`. The code is preserved:
 * `INVALID_PATH` for a malformed path or `..`, `PATH_OUTSIDE_WORKSPACE` for a
 * path (or symlink) outside the workspace's folders, `WORKSPACE_NOT_FOUND` /
 * `WORKSPACE_INVALID` for the workspace file itself.
 */
function asScopeApiError(err: WorkspaceError): ApiError {
  const meta: any = { code: err.code };
  if (err.details) meta.details = err.details;
  return new ApiError(err.message, meta);
}

/**
 * True when `candidate` is `parent` itself or lives underneath it.
 */
function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}


export class ReactoryFileService
  implements Reactory.Service.IReactoryFileService
{
  name: string = "ReactoryFileService";
  nameSpace: string = "core";
  version: string = "1.0.0";

  context: Reactory.Server.IReactoryContext;

  constructor(props: any, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }
  description?: string;
  tags?: string[];
  toString?(includeVersion?: boolean): string {
    throw new Error("Method not implemented.");
  }

  /**
   * Retrieves user files based on the provided parameters.
   * @param userId
   * @param path
   * @param options
   */
  getUserFiles(
    userId: string | ObjectId,
    rootPath: string = "/",
    options?: {
      limit?: number;
      offset?: number;
      sortBy?: string;
      sortOrder?: "asc" | "desc";
      search?: string;
      includeFolders?: boolean;
      /** When false (default), omit names starting with `.` (hidden files and folders). */
      includeHidden?: boolean;
      workspace?: string;
    }
  ): {
    path: string;
    workspace?: string;
    files: Reactory.Models.IReactoryFile[];
    folders: { name: string; path: string }[];
  } {
    const includeHidden = options?.includeHidden === true;
    let rootFolder = path.join(
      APP_DATA_ROOT,
      "profiles",
      userId.toString(),
      "files",
      this.context.partner._id.toString(),
      "home"
    );

    let _rootPath = rootPath;
    if (rootPath.indexOf("${") !== -1 && (this.context.hasRole("DEVELOPER") || this.context.hasRole("ADMIN"))) {
      // check if the root path is a template
      _rootPath = template(rootPath)({
        user_id: userId,
        partner_id: this.context.partner._id,
        APP_DATA_ROOT,    
      });
    }

    if (options?.workspace) {
      const desktopRoot = process.env.REACTOR_DESKTOP_ROOT ? path.join(os.homedir(), process.env.REACTOR_DESKTOP_ROOT) : os.homedir();
      const homeRoot = process.env.REACTOR_HOME_PATH || desktopRoot;
      const userHomeFolder = process.env.IS_DESKTOP_INSTALL === "true"
        ? homeRoot
        : path.join(APP_DATA_ROOT, "profiles", userId.toString(), "files", this.context.partner._id.toString(), "home");

      let workspaceFilePath = options.workspace;
      if (!path.isAbsolute(workspaceFilePath) || !fs.existsSync(workspaceFilePath)) {
        const relativeCandidate = path.join(userHomeFolder, workspaceFilePath.replace(/^\/+/, ""));
        if (fs.existsSync(relativeCandidate)) {
          workspaceFilePath = relativeCandidate;
        }
      }

      const emptyWorkspaceListing = (): {
        path: string;
        workspace?: string;
        files: Reactory.Models.IReactoryFile[];
        folders: { name: string; path: string }[];
      } => ({ path: rootPath, workspace: options.workspace, files: [], folders: [] });

      // A workspace was requested but cannot be resolved. Degrade to an empty
      // listing instead of silently falling through to the user's home folder,
      // which would present an unrelated root as if it were the workspace.
      if (!fs.existsSync(workspaceFilePath)) {
        logger.warn(
          `ReactoryFileService.getUserFiles: Workspace file ${options.workspace} could not be resolved; returning an empty listing`
        );
        return emptyWorkspaceListing();
      }

      const workspaceDir = path.dirname(workspaceFilePath);
      let workspaceFolders: { name: string; path: string }[] = [];

      try {
        // One JSONC reader for the whole feature (ReactoryWorkspaceService owns
        // it): comments, trailing commas and a BOM, the dialect VS Code writes.
        const { entries } = parseWorkspaceFile(fs.readFileSync(workspaceFilePath, "utf8"));

        entries.forEach((f) => {
          const resolvedFolderPath = resolveFolderPath(workspaceDir, f.path);
          const folderName = f.name || path.basename(resolvedFolderPath);
          if (fs.existsSync(resolvedFolderPath)) {
            workspaceFolders.push({
              name: folderName,
              path: resolvedFolderPath,
            });
          }
        });
      } catch (err) {
        logger.error(`ReactoryFileService.getUserFiles: Failed to parse workspace file ${workspaceFilePath}`, err);
        return emptyWorkspaceListing();
      }

      if (
        _rootPath === "/" ||
        _rootPath === "" ||
        _rootPath === workspaceFilePath ||
        _rootPath === workspaceDir
      ) {
        // The workspace root itself: expose the resolved workspace folders, in
        // the order the workspace file lists them (as VS Code does), unsorted.
        return {
          path: rootPath,
          workspace: options.workspace,
          files: [],
          folders: workspaceFolders,
        };
      }

      // A workspace explorer also requests folders by absolute path - either one
      // of the workspace's own folders or a directory nested inside one. Treat
      // those as a request to list that folder rather than as a path beneath the
      // user's home root, which is what the default branch below would do.
      if (path.isAbsolute(_rootPath)) {
        const requestedFolder = path.resolve(_rootPath);
        const withinWorkspace = workspaceFolders.some((folder) =>
          isPathInsideOrEqual(requestedFolder, path.resolve(folder.path))
        );

        if (withinWorkspace) {
          if (!fs.existsSync(requestedFolder) || !fs.statSync(requestedFolder).isDirectory()) {
            return emptyWorkspaceListing();
          }

          return {
            path: rootPath,
            workspace: options.workspace,
            ...this.listDirectoryContents(requestedFolder, requestedFolder, userId, includeHidden, rootPath),
          };
        }
      }
    }

    // [DESKTOP OVERRIDE]: If running in local desktop mode, bypass CDN folder
    if (process.env.IS_DESKTOP_INSTALL === "true") {
      const desktopRoot = process.env.REACTOR_DESKTOP_ROOT ? path.join(os.homedir(), process.env.REACTOR_DESKTOP_ROOT) : os.homedir();
      const homeRoot = process.env.REACTOR_HOME_PATH || desktopRoot;
      
      let resolvedFolder = homeRoot;
      if (_rootPath && _rootPath !== "/") {
        if (path.isAbsolute(_rootPath)) {
          if (_rootPath.startsWith(homeRoot)) {
            resolvedFolder = _rootPath;
          } else {
            resolvedFolder = path.join(homeRoot, _rootPath);
          }
        } else {
          resolvedFolder = path.join(homeRoot, _rootPath);
        }
      }
      rootFolder = resolvedFolder;
      _rootPath = resolvedFolder; // Set _rootPath to the absolute resolved path so folders and files are returned with absolute paths!
      logger.info(`ReactoryFileService.getUserFiles: Running in desktop mode, using root folder ${rootFolder}`);
    } else {
      if (_rootPath) {
        rootFolder = path.join(rootFolder, _rootPath);
      }
    }

    if (fs.existsSync(rootFolder) === false) {
      return { path: _rootPath, files: [], folders: [] };
    }

    return {
      path: rootPath,
      ...this.listDirectoryContents(rootFolder, _rootPath, userId, includeHidden, rootPath),
    };
  }

  /**
   * Reads one directory and shapes its entries the way `getUserFiles` returns
   * them. `folderPathBase` is prefixed onto child folder paths, and
   * `linkRootPath` is the virtual root used to build file links.
   */
  private listDirectoryContents(
    absoluteFolder: string,
    folderPathBase: string,
    userId: string | ObjectId,
    includeHidden: boolean,
    linkRootPath: string
  ): {
    files: Reactory.Models.IReactoryFile[];
    folders: { name: string; path: string }[];
  } {
    const files: Reactory.Models.IReactoryFile[] = [];
    const folders: { name: string; path: string }[] = [];

    // A file's `path` must be something `resolveContentPath(path, "user")` can
    // turn back into the same file. Only the hosted profile home
    // (`${APP_DATA_ROOT}/profiles/{user}/files/{partner}/home`) is exposed as a
    // data-root-relative path, which the client maps back to a home-relative
    // one. Anything else - desktop mode, or a workspace folder that happens to
    // live under APP_DATA_ROOT such as reactory-data - keeps its absolute path;
    // stripping the data root there produced `/plugins/readme.md`, which the
    // resolver joined under the home root and reported as FILE_NOT_FOUND.
    const appDataRoot = path.resolve(process.env.APP_DATA_ROOT ?? APP_DATA_ROOT ?? '/');
    const homeRoot = path.resolve(this.userHomeRoot());
    const exposeAsDataRootRelative = (filePath: string): string => {
      if (
        isPathInsideOrEqual(homeRoot, appDataRoot)
        && isPathInsideOrEqual(filePath, homeRoot)
      ) {
        return `/${path.relative(appDataRoot, filePath).split(path.sep).join('/')}`;
      }
      return filePath;
    };

    fs.readdirSync(absoluteFolder, { withFileTypes: true }).forEach((dirent) => {
      const isHiddenName = dirent.name.startsWith(".");
      if (isHiddenName && !includeHidden) {
        return;
      }
      if (dirent.isDirectory()) {
        folders.push({
          name: dirent.name,
          path: path.join(folderPathBase, dirent.name),
        });
      } else if (dirent.isFile()) {
        const filePath = path.join(absoluteFolder, dirent.name);
        const stats = fs.statSync(filePath);
        const ext = path.extname(dirent.name).replace(".", "");

        // ONE normalised string feeds BOTH the URL and the token.
        //
        // The link points into the user's private profile folder, which the CDN
        // only serves to the owner (or a share). Minting a short-lived token for
        // THIS caller keeps the explorer's preview and download links working —
        // see REACTORY-302016408/20261231/4075309483.
        //
        // The token is bound to the path it signs, so the path must be EXACTLY
        // the one the browser will request. Building it separately from the URL
        // is how it broke before: `linkRootPath` is the caller's root path, which
        // is "/" for the default listing, so a segment-array join produced
        // "profiles/{uid}/home///note.md" while the URL said
        // "profiles/{uid}/home/note.md" and the token never verified. path.join
        // collapses the separators once, and safeCDNUrl's own collapse cannot
        // then diverge from the signed path.
        const linkRelativePath = path
          .join("profiles", userId.toString(), "home", linkRootPath, dirent.name)
          .split(path.sep)
          .join("/");

        //@ts-ignore
        files.push({
          _id: new ObjectId(),
          filename: dirent.name,
          mimetype: this.getMimeType(ext) || "application/octet-stream",
          alias: dirent.name,
          size: stats.size,
          link: appendCdnAssetToken(safeCDNUrl(linkRelativePath), linkRelativePath, {
            userId: userId?.toString?.(),
          }),
          hash: Hash(filePath),
          uploadedBy: this.context.user._id,
          createdAt: stats.birthtime,
          updatedAt: stats.mtime,
          partner: this.context.partner._id,
          path: exposeAsDataRootRelative(filePath),
          alt: [],
          algo: "",
          owner: this.context.user._id,
        });
      }
    });

    // Listings are always name-ascending: nothing applies the sortBy/sortOrder
    // load options to user files, and the explorer needs siblings in a fixed
    // order rather than the filesystem's enumeration order.
    folders.sort((a, b) => compareNames(a.name, b.name));
    files.sort((a, b) => compareNames(a.filename ?? "", b.filename ?? ""));

    return { files, folders };
  }

  /**
   * Retrieves server files for administrative operations.
   * This method is restricted to ADMIN and DEVELOPER roles.
   * @param serverPath - Server path with template variable support (e.g., ${APP_DATA_ROOT}/workflows)
   * @param options - Load options including filtering and pagination
   */
  getServerFiles(
    serverPath: string = "${APP_DATA_ROOT}",
    options?: {
      limit?: number;
      offset?: number;
      sortBy?: string;
      sortOrder?: "asc" | "desc";
      search?: string;
      includeFolders?: boolean;
      includeHidden?: boolean;
      includeSystemFiles?: boolean;
      fileTypes?: string[];
    }
  ): {
    serverPath: string;
    files: any[];
    folders: any[];
    totalCount?: number;
    hasMore?: boolean;
  } {
    let rewriteServerPath = false;
    // Check permissions - only ADMIN and DEVELOPER roles can access server files
    if (!this.context.hasRole("ADMIN") && !this.context.hasRole("DEVELOPER")) {
      throw new ApiError("Access denied. Admin or Developer role required for server file access.");
    }

    let resolvedPath = serverPath;

    if(resolvedPath.endsWith('/')) { 
      resolvedPath = resolvedPath.substring(0, resolvedPath.length - 1);
    }
    
    // Resolve template variables in server path
    if (serverPath.indexOf("${") >= 0) {
      try {
        resolvedPath = template(serverPath)({
          APP_DATA_ROOT,
          user_id: this.context.user._id,
          partner_id: this.context.partner._id,
        });
        rewriteServerPath = true;
      } catch (templateError) {
        logger.error("Failed to resolve server path template:", templateError);
        throw new ApiError(`Invalid server path template: ${serverPath}`);
      }
    }

    if (!fs.existsSync(resolvedPath)) {
      return { 
        serverPath, 
        files: [], 
        folders: [],
        totalCount: 0,
        hasMore: false
      };
    }

    const defaultOptions: any = {
      limit: 50,
      offset: 0,
      sortBy: "name",
      sortOrder: "asc" as const,
      search: "",
      includeFolders: true,
      includeHidden: false,
      includeSystemFiles: true,
      fileTypes: [],
      ...options
    };

    let files: any[] = [];
    let folders: any[] = [];

    // Helper function to determine file permissions (simplified for now)
    const getFilePermissions = (filePath: string, stats: fs.Stats) => ({
      read: true, // For now, assume admin has read access
      write: !stats.isDirectory(), // Can write to files but not folders by default
      delete: true, // Admin can delete
      execute: stats.mode & parseInt('0111', 8) ? true : false
    });

    // Helper function to check if file should be included
    const shouldIncludeFile = (name: string, isHidden: boolean, stats: fs.Stats) => {
      // Check hidden files
      if (isHidden && !defaultOptions.includeHidden) {
        return false;
      }

      // Check system files (simplified - files in system directories)
      const isSystemFile = resolvedPath.includes("system") || name.startsWith(".");
      if (isSystemFile && !defaultOptions.includeSystemFiles) {
        return false;
      }

      // Check file types
      if (defaultOptions.fileTypes && defaultOptions.fileTypes.length > 0) {
        const extension = path.extname(name).toLowerCase();
        const hasMatchingType = defaultOptions.fileTypes.some(type => 
          name.toLowerCase().includes(type.toLowerCase()) || 
          extension === type.toLowerCase()
        );
        if (!hasMatchingType) {
          return false;
        }
      }

      // Check search query
      if (defaultOptions.search && !name.toLowerCase().includes(defaultOptions.search.toLowerCase())) {
        return false;
      }

      return true;
    };

    // Read directory contents
    try {
      const dirents = fs.readdirSync(resolvedPath, { withFileTypes: true });
      
      dirents.forEach((dirent) => {
        const isHidden = dirent.name.startsWith(".");
        const fullPath = path.join(resolvedPath, dirent.name);
        const stats = fs.statSync(fullPath);

        if (!shouldIncludeFile(dirent.name, isHidden, stats)) {
          return;
        }

        if (dirent.isDirectory() && defaultOptions.includeFolders) {
          // Count files in directory (for fileCount)
          let fileCount = 0;
          try {
            const subItems = fs.readdirSync(fullPath, { withFileTypes: true });
            fileCount = subItems.filter(item => item.isFile()).length;
          } catch (error) {
            fileCount = 0; // Can't access subdirectory
          }



          folders.push({
            name: dirent.name,
            path: dirent.name, // Relative path
            fullPath: rewriteServerPath ? path.join(serverPath, dirent.name) : fullPath,
            created: stats.birthtime,
            modified: stats.mtime,
            size: 0, // Directories don't have size
            fileCount: fileCount,
            permissions: getFilePermissions(fullPath, stats)
          });
        } else if (dirent.isFile()) {
          const extension = path.extname(dirent.name).toLowerCase().replace(".", "");
          const isSystemFile = resolvedPath.includes("system") || dirent.name.startsWith(".");

          files.push({
            id: Hash(fullPath).toString(), // Use hash as ID
            name: dirent.name,
            mimetype: this.getMimeType(extension),
            extension: extension,
            size: stats.size,
            path: dirent.name, // Relative path
            fullPath: rewriteServerPath ? path.join(serverPath, dirent.name) : fullPath,
            created: stats.birthtime,
            modified: stats.mtime,
            accessed: stats.atime,
            checksum: Hash(fullPath).toString(),
            isSystemFile: isSystemFile,
            isHidden: isHidden,
            permissions: getFilePermissions(fullPath, stats),
            metadata: JSON.stringify({
              mode: stats.mode.toString(8),
              uid: stats.uid,
              gid: stats.gid,
              nlink: stats.nlink
            })
          });
        }
      });
    } catch (error) {
      logger.error(`Error reading server directory ${resolvedPath}:`, error);
      throw new ApiError(`Failed to read server directory: ${resolvedPath}`);
    }

    // Sort results
    const sortKey = defaultOptions.sortBy;
    const sortOrder = defaultOptions.sortOrder;
    const sortFn = (a: any, b: any) => {
      let aVal = a[sortKey] || a.name || "";
      let bVal = b[sortKey] || b.name || "";
      
      if (sortKey === "modified" || sortKey === "created") {
        aVal = new Date(aVal).getTime();
        bVal = new Date(bVal).getTime();
      } else if (sortKey === "size") {
        aVal = a.size || 0;
        bVal = b.size || 0;
      } else {
        aVal = aVal.toString().toLowerCase();
        bVal = bVal.toString().toLowerCase();
      }
      
      const result = aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
      return sortOrder === "desc" ? -result : result;
    };

    folders.sort(sortFn);
    files.sort(sortFn);

    // Apply pagination
    const allItems = [...folders, ...files];
    const totalCount = allItems.length;
    const startIndex = defaultOptions.offset || 0;
    const endIndex = startIndex + (defaultOptions.limit || 50);
    
    // Separate paginated results back into folders and files
    const paginatedItems = allItems.slice(startIndex, endIndex);
    const paginatedFolders = paginatedItems.filter(item => !item.id); // Folders don't have id
    const paginatedFiles = paginatedItems.filter(item => item.id); // Files have id

    return {
      serverPath,
      files: paginatedFiles,
      folders: paginatedFolders,
      totalCount: totalCount,
      hasMore: endIndex < totalCount
    };
  }

  /**
   * Get MIME type for file extension (simplified implementation)
   */
  private getMimeType(extension: string): string {
    const mimeTypes: { [key: string]: string } = {
      'json': 'application/json',
      'js': 'application/javascript',
      'ts': 'application/typescript',
      'txt': 'text/plain',
      'md': 'text/markdown',
      'html': 'text/html',
      'css': 'text/css',
      'xml': 'application/xml',
      'yaml': 'application/yaml',
      'yml': 'application/yaml',
      'png': 'image/png',
      'jpg': 'image/jpeg',
      'jpeg': 'image/jpeg',
      'gif': 'image/gif',
      'pdf': 'application/pdf',
      'zip': 'application/zip',
    };
    
    return mimeTypes[extension] || 'application/octet-stream';
  }

  async getUserFileByPath(
    filePath: string
  ): Promise<Reactory.Models.IReactoryFileModel> {
    let file = await ReactoryFileModel.findOne({
      $or: [
        { path: filePath, owner: this.context.user._id },
        { filename: path.basename(filePath), path: path.dirname(filePath), owner: this.context.user._id }
      ]
    }).exec();
    if (!file) {
      let resolvedPath = filePath;
      if (fs.existsSync(resolvedPath) === false) {
        resolvedPath = path.join(APP_DATA_ROOT, filePath);
      }
      if (fs.existsSync(resolvedPath) === false) {
        return null;
      }

      let dirName = path.dirname(filePath);

      file = new ReactoryFileModel({        
        path: dirName,
        owner: this.context.user._id,
        partner: this.context.partner._id,
        filename: path.basename(filePath),
        mimetype: this.getMimeType(path.extname(filePath)),
        alias: path.basename(filePath),
      });
    }

    return file as Reactory.Models.IReactoryFileModel;    
  }

  getFileSize(file: Reactory.Models.IReactoryFileModel): number {
    let filepath = path.join(APP_DATA_ROOT, file.path, file.filename);
    if (fs.existsSync(filepath) === true) {
      const stats = fs.statSync(filepath);
      return stats.size;
    }
    return file.size || -1;
  }
  getContentBytes(path: string): number {
    throw new Error("Method not implemented.");
  }

  getContentBytesAsString(path: string, encoding: BufferEncoding): string {
    let contentString: string = null;

    if (fs.existsSync(path)) {
      contentString = fs.readFileSync(path, { encoding: "utf-8" });
      const buff = Buffer.from(contentString);
      return buff.toString(encoding || "base64");
    } else {
      throw new ApiError(`File ${path} does not exists`);
    }
  }

  /**
   * Compute the user's home folder — `${APP_DATA_ROOT}/profiles/{userId}/files/{partnerId}/home`.
   * Mirrors the base path used by `getUserFiles`.
   */
  private userHomeRoot(): string {
    const appDataRoot = process.env.APP_DATA_ROOT ?? APP_DATA_ROOT;
    if (process.env.IS_DESKTOP_INSTALL === "true") {
      const desktopRoot = process.env.REACTOR_DESKTOP_ROOT
        ? path.join(os.homedir(), process.env.REACTOR_DESKTOP_ROOT)
        : os.homedir();
      return process.env.REACTOR_HOME_PATH || desktopRoot;
    }
    return path.join(
      appDataRoot,
      "profiles",
      this.context.user._id.toString(),
      "files",
      this.context.partner._id.toString(),
      "home",
    );
  }

  /**
   * Resolve a scoped path to an absolute filesystem path, confined to the
   * scope's root. Shared by readFileContent and writeFileContent.
   *
   * - `server` scope: rooted at APP_DATA_ROOT; supports `${APP_DATA_ROOT}`
   *   template expansion. ADMIN/DEVELOPER only (caller enforces).
   * - `user` scope: rooted at the current user's home folder. No template
   *   expansion — paths are always relative to the user's home.
   * - `workspace` scope: confined to the folders the named `.code-workspace`
   *   file lists (`workspace` is the path of that file). No home-root
   *   confinement — that is what lets a workspace folder outside home be
   *   previewed and edited (finding F3).
   */
  private resolveContentPath(
    inputPath: string,
    scope: ReactoryFileContentScope = "server",
    workspace?: string,
  ): string {
    const appDataRoot = process.env.APP_DATA_ROOT ?? APP_DATA_ROOT;

    if (scope === "workspace") {
      const userId = this.context?.user?._id?.toString();
      if (!userId) {
        throw new ApiError("Authentication required.", { code: "ACCESS_DENIED" });
      }
      try {
        return resolveWorkspaceContentPath(inputPath, workspace, {
          userId,
          partnerId: this.context?.partner?._id?.toString(),
        });
      } catch (err) {
        if (err instanceof WorkspaceError) throw asScopeApiError(err);
        throw err;
      }
    }

    if (scope === "user") {
      const rootAbs = path.resolve(this.userHomeRoot());

      // Two accepted input forms:
      //   1. "Absolute under home" — e.g. `/Users/wweber/foo.json` when home is
      //      `/Users/wweber` (desktop mode). Use as-is.
      //   2. "Home-relative" — e.g. `/docs/foo.txt` or `docs/foo.txt`. Strip a
      //      leading slash and join under the home root.
      //
      // The `startsWith` home-confinement check at the end catches any path
      // that escapes (e.g. `../../etc/passwd`).
      let absolute: string;
      const candidate = path.isAbsolute(inputPath) ? path.resolve(inputPath) : null;
      if (candidate && (candidate === rootAbs || candidate.startsWith(rootAbs + path.sep))) {
        absolute = candidate;
      } else {
        const relative = inputPath.replace(/^\/+/, "");
        absolute = path.resolve(rootAbs, relative);
      }

      if (absolute !== rootAbs && !absolute.startsWith(rootAbs + path.sep)) {
        throw new ApiError(
          `Path ${inputPath} escapes the user's home folder`,
          { code: "INVALID_PATH" },
        );
      }
      return absolute;
    }

    let expanded = inputPath;
    if (expanded.indexOf("${") >= 0) {
      expanded = template(expanded)({
        APP_DATA_ROOT: appDataRoot,
        user_id: this.context.user._id,
        partner_id: this.context.partner._id,
      });
    }

    const rootAbs = path.resolve(appDataRoot);
    const absolute = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(rootAbs, expanded);

    if (absolute !== rootAbs && !absolute.startsWith(rootAbs + path.sep)) {
      throw new ApiError(
        `Path ${inputPath} escapes the allowed root`,
        { code: "INVALID_PATH" },
      );
    }
    return absolute;
  }

  /**
   * Assert the caller has access for the given scope.
   * - server: ADMIN/DEVELOPER only.
   * - user: any authenticated user (confinement to their own home is enforced
   *   by `resolveContentPath('user')`).
   * - workspace: any authenticated user, given the workspace file. Ownership is
   *   proved when the file is resolved: it must sit in the caller's own home or
   *   their own `REACTOR_WORKSPACE_ROOT/<userId>`, so another user's workspace
   *   is never reachable here. A missing descriptor is refused rather than
   *   defaulted, so nothing is read without one.
   */
  private assertContentAccess(scope: ReactoryFileContentScope, workspace?: string): void {
    if (scope === "workspace") {
      if (!this.context.user?._id) {
        throw new ApiError("Authentication required.", { code: "ACCESS_DENIED" });
      }
      if (typeof workspace !== "string" || workspace.trim().length === 0) {
        throw new ApiError('A workspace is required for scope "workspace"', {
          code: "INVALID_PATH",
        });
      }
      return;
    }
    if (scope === "user") {
      if (!this.context.user?._id) {
        throw new ApiError("Authentication required.", { code: "ACCESS_DENIED" });
      }
      return;
    }
    if (!this.context.hasRole("ADMIN") && !this.context.hasRole("DEVELOPER")) {
      throw new ApiError("Access denied. Admin or Developer role required.", {
        code: "ACCESS_DENIED",
      });
    }
  }

  /**
   * Read a text file's contents plus a deterministic revision hash.
   * Revision = sha256(content) first 16 hex chars.
   *
   * @param scope - 'server' (ADMIN/DEVELOPER, rooted at APP_DATA_ROOT),
   *   'user' (any authenticated user, rooted at their home folder) or
   *   'workspace' (the folders a `.code-workspace` file lists).
   * @param workspace - path of the `.code-workspace` file; required for
   *   'workspace' and ignored otherwise.
   */
  async readFileContent(
    inputPath: string,
    scope: ReactoryFileContentScope = "server",
    workspace?: string,
  ): Promise<{
    content: string;
    revision: string;
    mimetype: string;
    bytes: number;
    modified: Date;
  }> {
    this.assertContentAccess(scope, workspace);

    const absolute = this.resolveContentPath(inputPath, scope, workspace);

    if (!fs.existsSync(absolute)) {
      throw new ApiError(`File not found: ${inputPath}`, {
        code: "FILE_NOT_FOUND",
      });
    }

    const stats = fs.statSync(absolute);
    const buffer = fs.readFileSync(absolute);
    const content = buffer.toString("utf-8");
    const revision = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex")
      .slice(0, 16);

    const extension = path.extname(absolute).toLowerCase().replace(".", "");
    const mimetype = extension === "txt" ? "text/plain" : this.getMimeType(extension);

    return {
      content,
      revision,
      mimetype,
      bytes: stats.size,
      modified: stats.mtime,
    };
  }

  /**
   * Write a text file's contents.
   * Optimistic concurrency: if `baseRevision` is provided and the on-disk
   * revision differs, throws STALE_REVISION unless `force === true`.
   *
   * @param scope - 'server' (ADMIN/DEVELOPER), 'user' (owner-scoped) or
   *   'workspace' (the folders a `.code-workspace` file lists).
   * @param workspace - path of the `.code-workspace` file; required for
   *   'workspace' and ignored otherwise.
   */
  async writeFileContent(
    inputPath: string,
    content: string,
    baseRevision?: string,
    force?: boolean,
    scope: ReactoryFileContentScope = "server",
    workspace?: string,
  ): Promise<{ revision: string; savedAt: Date; bytesWritten: number }> {
    this.assertContentAccess(scope, workspace);

    const buffer = Buffer.from(content, "utf-8");
    if (buffer.byteLength > MAX_EDITABLE_BYTES) {
      throw new ApiError(
        `Content exceeds maximum editable size (${MAX_EDITABLE_BYTES} bytes)`,
        { code: "FILE_TOO_LARGE", maxBytes: MAX_EDITABLE_BYTES },
      );
    }

    const absolute = this.resolveContentPath(inputPath, scope, workspace);

    if (baseRevision && fs.existsSync(absolute) && force !== true) {
      const currentBuffer = fs.readFileSync(absolute);
      const currentRevision = crypto
        .createHash("sha256")
        .update(currentBuffer)
        .digest("hex")
        .slice(0, 16);
      if (currentRevision !== baseRevision) {
        throw new ApiError(
          `Stale revision: on-disk revision ${currentRevision} does not match base ${baseRevision}`,
          { code: "STALE_REVISION", currentRevision },
        );
      }
    }

    // Ensure the parent directory exists (user scope often writes to
    // freshly-created subfolders — server scope rarely does but it's cheap).
    const parent = path.dirname(absolute);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }

    await writeFilePromise(absolute, buffer);
    const revision = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex")
      .slice(0, 16);

    return {
      revision,
      savedAt: new Date(),
      bytesWritten: buffer.byteLength,
    };
  }

  /**
   * Public helper so callers (e.g. FileSSETransportManager, resolvers) can
   * resolve a scoped path to an absolute path without reaching into internals.
   */
  resolveScopedPath(
    inputPath: string,
    scope: ReactoryFileContentScope,
    workspace?: string,
  ): string {
    return this.resolveContentPath(inputPath, scope, workspace);
  }

  async downloadFile(
    url: string,
    options?: RequestInit,
    outputPath?: string
  ): Promise<IFileDownloadResult> {
    let result: IFileDownloadResult = {
      savedAs: "",
      error: null,
      success: false,
      original: null,
      mimetype: null,
      size: 0,
    };

    try {
      let original = "";
      let filename = `${APP_DATA_ROOT}${
        outputPath || `/temp/${new ObjectID()}.download`
      }`;

      await fetch(url, options)
        .then((response: Response) => {
          response.headers.forEach((value, name) => {
            logger.debug(`${name} -> ${value}`);
            switch (name) {
              case "content-type": {
                result.mimetype = value;
                break;
              }
              case "content-length": {
                result.size = parseInt(`${value}`, 10);
                break;
              }
            }
          });

          return response.arrayBuffer();
        })
        .then((buff: ArrayBuffer) =>
          writeFilePromise(filename, Buffer.from(buff))
        )
        .then();

      result.original = path.basename(url);
      result.success = true;
      result.savedAs = filename;

      return result;
    } catch (downloadError) {
      logger.error(`Could not download file ${url}`, downloadError);
      throw downloadError;
    }
  }

  async generateFileChecksum(
    filename: string,
    algo: string = "sha1"
  ): Promise<string> {
    const checksumPromise = new Promise((resolve, reject) => {
      try {
        const $file = fs.createReadStream(filename);
        const hash = crypto.createHash(algo);
        hash.setEncoding("hex");

        $file.on("end", () => {
          hash.end();
          resolve(hash.read()); // the desired sha1sum
        });

        // read all file and pipe it (write it) to the hash object
        $file.pipe(hash);
      } catch (failure) {
        logger.error("🚨 Error generating checksum");
        reject(
          new ApiError(
            `Unable to process checksum for ${filename}\n:${failure.message}`
          )
        );
      }
    });

    const checksum: string = await checksumPromise.then();

    return checksum;
  }

  async downloadAndCatalog(args: {
    url: string;
    options: RequestInit;
    fileOptions: any;
  }): Promise<Reactory.IReactoryFileModel> {
    const { url, options, fileOptions } = args;
    const id = new ObjectID();
    const randomName = `${id}.${getExtension(url)}`;
    const that = this;
    logger.debug(`FileService.ts downloadAndCatalog(url: ${args.url}) = start`);

    return this.downloadFile(url, options, `/temp/${randomName}`).then(
      (downloadResult: IFileDownloadResult) => {
        logger.debug(`File download result 🟢`, { downloadResult });

        return that
          .catalogFile(
            downloadResult.savedAs,
            downloadResult.mimetype || "",
            downloadResult.savedAs,
            "",
            this.context.partner
          )
          .then((fileModel: Reactory.IReactoryFileModel) => {
            fileModel.filename = downloadResult.original;
            fileModel.alias = downloadResult.savedAs;
            fileModel.link = `${downloadResult.savedAs}`.replace(
              APP_DATA_ROOT,
              CDN_ROOT
            );
            fileModel.created = new Date();
            fileModel.ttl = fileModel.ttl || -1;

            logger.debug(
              `downloadAndCatalog(url: ${args.url}) = end`,
              fileModel
            );

            return fileModel.save();
          });
      }
    );
  }

  async removeFilesForContext(
    context: string
  ): Promise<Reactory.Models.IReactoryFileModel[]> {
    let fordeletion: Reactory.Models.IReactoryFileModel[] =
      await this.getFileModelsForContext(context).then();

    if (fordeletion.length > 0) {
      const removedResult = await ReactoryFileModel.deleteMany({
        uploadContext: context,
      }).then();
      if (removedResult.deletedCount === fordeletion.length) {
        return fordeletion;
      } else {
        throw new ApiError(
          `Files for removal (${fordeletion.length}) and removed file count (${removedResult.deletedCount}) mismatch.`
        );
      }
    }
  }
  async getFileModelsForContext(
    context: string
  ): Promise<Reactory.Models.IReactoryFileModel[]> {
    return ReactoryFileModel.find({ uploadContext: context });
  }

  async getRemote(
    url: string,
    method: string = "GET",
    headers: HeadersInit | any = {},
    save: boolean,
    options?: {
      ttl?: number;
      sync?: boolean;
      owner?: ObjectId;
      permissions?: Reactory.Models.IReactoryFilePermissions;
      public: boolean;
    }
  ): Promise<Reactory.Models.IReactoryFileModel> {
    try {
      logger.debug(`🚨 Fetching Remote File. ${url}`);
      const reactoryFile: Reactory.Models.IReactoryFileModel =
        await this.downloadAndCatalog({
          url,
          options: {
            method,
            headers,
          },
          fileOptions: {},
        }).then();

      reactoryFile.uploadedBy = this.context.user._id;
      reactoryFile.tags = ["downloaded"];

      await reactoryFile.save().then();

      logger.debug(
        `🟢 Remote file ${url} downloaded and saved => ${reactoryFile.filename}`
      );

      return reactoryFile;
    } catch (downloadAndCatalogError) {
      logger.error(
        `🔴 An error occured while downloading and cataloging remote file: ${downloadAndCatalogError}`,
        downloadAndCatalogError
      );

      throw new ApiError(
        `An error occured while downloading and cataloging remote file ${url}`,
        downloadAndCatalogError
      );
    }
  }

  setFileModel(
    file: Reactory.Models.IReactoryFileModel
  ): Promise<Reactory.Models.IReactoryFileModel> {
    throw new Error("Method not implemented.");
  }

  /**
   * The id of the signed-in caller, as a string, or undefined when there is no user.
   */
  private callerId(): string | undefined {
    return ReactoryFileService.toIdString(this.context?.user?._id);
  }

  /**
   * String form of a user reference: an ObjectId, a plain id string or a
   * populated document all normalise to the same hex string.
   */
  private static toIdString(value: any): string | undefined {
    if (value === null || value === undefined) return undefined;
    // A populated document carries its id on _id; an ObjectId or a plain id
    // string is its own id.
    const candidate = value._id !== undefined ? value._id : value;
    if (candidate === null || candidate === undefined) return undefined;
    const text = candidate.toString();
    return text.length > 0 ? text : undefined;
  }

  /**
   * True when the caller is the file's owner. Both `owner` (legacy) and
   * `uploadedBy` count as ownership.
   */
  private isFileOwner(file: Reactory.Models.IReactoryFileModel): boolean {
    const caller = this.callerId();
    if (!caller || !file) return false;
    return ReactoryFileService.toIdString(file.owner) === caller
      || ReactoryFileService.toIdString(file.uploadedBy) === caller;
  }

  private isAdmin(): boolean {
    return this.context?.hasRole?.('ADMIN') === true;
  }

  private isDeveloper(): boolean {
    return this.context?.hasRole?.('DEVELOPER') === true;
  }

  /**
   * Roles the caller holds, for the role-based branch of a file ACL.
   */
  private callerRoles(): string[] {
    const held: string[] = [];
    const user: any = this.context?.user;
    if (Array.isArray(user?.roles)) held.push(...user.roles.map((role: any) => String(role)));
    for (const role of ['USER', 'ADMIN', 'DEVELOPER']) {
      try {
        if (this.context?.hasRole?.(role) === true && !held.includes(role)) held.push(role);
      } catch {
        // A context that throws on hasRole simply does not hold the role.
      }
    }
    return held;
  }

  /**
   * A file is readable by: an ADMIN, its owner/uploader, anybody once it is
   * marked public or published, or a caller an ACL entry explicitly includes.
   *
   * The ACL branch is the same evaluation the served-asset route uses
   * (`FileAccessControl.fileAclGrantsUser`), so "the API says you may read it"
   * and "the CDN will serve it to you" cannot disagree.
   */
  private canReadFile(file: Reactory.Models.IReactoryFileModel): boolean {
    if (this.isAdmin()) return true;
    if (this.isFileOwner(file)) return true;
    if (file.public === true || file.published === true) return true;
    return fileAclGrantsUser(file, { userId: this.callerId(), roles: this.callerRoles() });
  }

  /**
   * Load the file document by id. An id that is not an ObjectId, or that does
   * not resolve, gives null.
   */
  private async loadFileModel(id: string): Promise<Reactory.Models.IReactoryFileModel> {
    if (!id || !ObjectId.isValid(id)) return null;
    const oid = ObjectId.createFromHexString(id as string);
    return await ReactoryFileModel.findOne({
      $or: [{ _id: oid }, { id: oid }],
    }).exec();
  }

  /**
   * Read a file's metadata.
   *
   * The owner test used to be a `@roles` template —
   * `${arguments[0].owner._id === context.user._id}` — but the decorator
   * evaluates a template against the wrapper's own `arguments`, where
   * `arguments[0]` is the id STRING. `arguments[0].owner` is undefined, reading
   * `._id` throws, and decorators.ts swallows the error leaving the check
   * false: the owner branch could never pass for anybody. The decision lives in
   * the body now.
   *
   * ADMIN, the owner/uploader, or a public/published file is readable. Anything
   * else answers null — the caller's "nothing to show" — which does not reveal
   * whether the id exists. Callers must not turn that into an error.
   */
  @roles(["USER", "ADMIN"])
  async getFileModel(id: string): Promise<Reactory.Models.IReactoryFileModel> {
    const file = await this.loadFileModel(id);
    if (!file) return null;
    return this.canReadFile(file) ? file : null;
  }

  /**
   * Mark a file readable by every signed-in user (public / published). Nothing
   * else in the codebase sets these flags, so a tutor had no way to make a
   * lesson attachment readable by a student. ADMIN or the owner/uploader only:
   * anybody else is refused. Returns the updated model, or null when the id
   * does not resolve.
   */
  @roles(["USER", "ADMIN"])
  async setFileAccess(
    id: string,
    access: { public?: boolean; published?: boolean }
  ): Promise<Reactory.Models.IReactoryFileModel> {
    const file = await this.loadFileModel(id);
    if (!file) return null;
    if (this.isAdmin() === false && this.isFileOwner(file) === false) {
      throw new InsufficientPermissions(
        `User [${this.callerId() ?? 'anonymous'}] does not have permissions to execute setFileAccess`,
        { id, access }
      );
    }
    if (typeof access?.public === 'boolean') file.public = access.public;
    if (typeof access?.published === 'boolean') file.published = access.published;
    await file.save();
    return file;
  }
  /**
   * Share ONE file with specific people.
   *
   * This is the piece that did not exist: the only access model a file had was
   * the global `public`/`published` flag, so sharing a file with a single
   * colleague was not expressible. A share is an ACL entry
   * (`permissions.usersIncluded`, or a role grant) on THIS file — never on a
   * folder, so sharing one document can never publish the user's home folder.
   *
   * OWNER or ADMIN only. Revoked by `revokeFileShare`.
   */
  @roles(["USER", "ADMIN"])
  async shareFile(
    id: string,
    grant: { userEmails?: string[]; userIds?: string[]; roles?: string[] }
  ): Promise<Reactory.Models.IReactoryFileModel> {
    const file = await this.loadFileModel(id);
    if (!file) return null;
    if (this.isAdmin() === false && this.isFileOwner(file) === false) {
      throw new InsufficientPermissions(
        `User [${this.callerId() ?? 'anonymous'}] does not have permissions to share this file`,
        { id }
      );
    }

    const userIds = new Set<string>();
    for (const candidate of grant?.userIds ?? []) {
      if (ObjectId.isValid(String(candidate))) userIds.add(String(candidate));
    }

    const emails = (grant?.userEmails ?? [])
      .map((email: any) => String(email).trim().toLowerCase())
      .filter((email: string) => email.length > 0);

    if (emails.length > 0) {
      // Required lazily so importing the file service does not load every model.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const User = require('@reactory/server-modules/reactory-core/models/User').default;
      const users: any[] = await User.find({ email: { $in: emails } }).select('_id').lean();
      users.forEach((user: any) => userIds.add(String(user._id)));
    }

    const existing: any[] = Array.isArray(file.permissions)
      ? (file.permissions as any[])
      : [];
    const first: any = existing.length > 0 && existing[0] ? existing[0] : {};

    const includedIds = (first.usersIncluded ?? []).map((value: any) => String(value));

    userIds.forEach((value: string) => {
      if (!includedIds.includes(value)) includedIds.push(value);
    });

    const roles = Array.from(new Set([
      ...(first.roles ?? []).map((role: any) => String(role)),
      ...(grant?.roles ?? []).map((role: any) => String(role)),
    ]));

    const entry = {
      roles,
      usersIncluded: includedIds.map((value: string) => new ObjectId(value)),
      usersExcluded: first.usersExcluded ?? [],
      partnersIncluded: first.partnersIncluded ?? [],
      partnersExcluded: first.partnersExcluded ?? [],
    };

    (file as any).permissions = [entry, ...existing.slice(1)];
    await file.save();

    logger.debug(`Shared file ${id} with ${includedIds.length} user(s) and ${roles.length} role(s)`);
    return file;
  }

  /**
   * Revoke a share previously granted by `shareFile`.
   *
   * Removes the named users/roles from the ACL entry; when nothing is left the
   * entry is dropped entirely, returning the file to owner-only.
   */
  @roles(["USER", "ADMIN"])
  async revokeFileShare(
    id: string,
    grant: { userEmails?: string[]; userIds?: string[]; roles?: string[] }
  ): Promise<Reactory.Models.IReactoryFileModel> {
    const file = await this.loadFileModel(id);
    if (!file) return null;
    if (this.isAdmin() === false && this.isFileOwner(file) === false) {
      throw new InsufficientPermissions(
        `User [${this.callerId() ?? 'anonymous'}] does not have permissions to revoke a share on this file`,
        { id }
      );
    }

    const revokeIds = new Set<string>();
    for (const candidate of grant?.userIds ?? []) {
      if (ObjectId.isValid(String(candidate))) revokeIds.add(String(candidate));
    }

    const emails = (grant?.userEmails ?? [])
      .map((email: any) => String(email).trim().toLowerCase())
      .filter((email: string) => email.length > 0);

    if (emails.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const User = require('@reactory/server-modules/reactory-core/models/User').default;
      const users: any[] = await User.find({ email: { $in: emails } }).select('_id').lean();
      users.forEach((user: any) => revokeIds.add(String(user._id)));
    }

    const revokeRoles = new Set((grant?.roles ?? []).map((role: any) => String(role)));
    const revokeEverything = revokeIds.size === 0 && revokeRoles.size === 0;

    const existing: any[] = Array.isArray(file.permissions) ? (file.permissions as any[]) : [];
    const remaining = existing
      .map((entry: any) => {
        if (revokeEverything) return null;
        const usersIncluded = (entry?.usersIncluded ?? [])
          .filter((value: any) => !revokeIds.has(String(value)));
        const roles = (entry?.roles ?? [])
          .filter((role: any) => !revokeRoles.has(String(role)));
        const stillHasGrant =
          usersIncluded.length > 0 || roles.length > 0
          || (entry?.partnersIncluded ?? []).length > 0;
        if (!stillHasGrant) return null;
        return { ...entry, usersIncluded, roles };
      })
      .filter((entry: any) => entry !== null);

    (file as any).permissions = remaining;
    await file.save();

    logger.debug(`Revoked share on file ${id}; ${remaining.length} ACL entry(ies) remain`);
    return file;
  }

  sync(): Promise<Reactory.Models.IReactoryFileModel[]> {
    throw new Error("Method not implemented.");
  }
  clean(): Promise<Reactory.Models.IReactoryFileModel[]> {
    throw new Error("Method not implemented.");
  }
  onStartup(): Promise<any> {
    this.context.log(
      `File Service ${this.nameSpace}.${this.name}@${
        this.version
      } ${this.context.colors.green("STARTUP OKAY")} ✅`
    );
    return Promise.resolve(true);
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(
    executionContext: Reactory.Server.IReactoryContext
  ): boolean {
    this.context = executionContext;
    return true;
  }

  uploadFile = async (
    args: Reactory.Service.FileUploadArgs
  ): Promise<Reactory.Models.IReactoryFileModel> => {
    return new Promise(async (resolve, reject) => {
      const {
        uploadContext,
        file,
        isUserSpecific = false,
        rename = true,
        catalog = true,        
      } = args;
      const { createReadStream, filename, mimetype, encoding } = await file;
      const { user, partner } = this.context;

      logger.debug(
        `ReactoryFileServer.uploadFile() - start ⭕ ${filename} - ${mimetype} ${encoding}`
      );

      const stream: NodeJS.ReadStream = createReadStream();

      let extension = getExtension(filename);

      let $filename =
        rename === true
          ? `${sha1(new Date().getTime().toString())}.${extension}`
          : filename;

      if (args.filename) {
        if (args.filename.indexOf(".") === -1)
          $filename = `${args.filename}.${extension}`;
        else $filename = args.filename;
      }

      //set the default path/folder to the user/files/partner/
      let virtualPath = `profiles/${user._id}/files/${partner._id}/home/${args.virtualPath || ''}`;

      //general path
      if (isUserSpecific === false) {        
        // if there is a virtual path, use it.
        if (args.virtualPath) virtualPath = args.virtualPath;
      }

      // establish physical path
      let physicalPath = path.join(process.env.APP_DATA_ROOT, virtualPath);
      // get the virtual path
      let virtualFilePath = path.join(virtualPath, $filename);
      // get the physical file and pathname
      let phyicalFilePath = path.join(physicalPath, $filename);

      let web_link = safeCDNUrl(virtualFilePath);

      //make sure the folder structure exists before attemptying the write
      if (fs.existsSync(physicalPath) === false) {
        fs.mkdirSync(physicalPath, { recursive: true });
      }

      // Flag to tell if a stream had an error.
      let hadStreamError: boolean = null;

      //ahndles any errors during upload / processing of file
      const handleStreamError = (error: any) => {
        // Do not enter twice in here.
        logger.error(
          `ReactoryFileServer.uploadFile() - start ⭕ ${filename} ==> 🚨 Error in stream`,
          { error }
        );
        if (hadStreamError) {
          return;
        }

        hadStreamError = true;

        // Cleanup: delete the saved path.
        if (phyicalFilePath) {
          // eslint-disable-next-line consistent-return
          return fs.unlink(phyicalFilePath, () => {
            reject(error);
          });
        }

        // eslint-disable-next-line consistent-return
        reject(error);
      };

      const catalogFile = () => {
        // Check if image is valid
        const fileStats: fs.Stats = fs.statSync(phyicalFilePath);
        logger.debug(
          `ReactoryFileServer.uploadFile() - ✅ ${filename} ${fileStats.size} received ==> CATALOGGING`
        );

        let upload_context = uploadContext;
        if (upload_context.indexOf("${") >= 0) {
          try {
            upload_context = template(upload_context)({
              user_id: this.context.user._id,
              partner_id: this.context.partner._id,
            });
          } catch (templateError) {
            upload_context = `reactory::failed::context`;
          }
        }
        //
        const reactoryFile: any = {
          id: new ObjectId(),
          filename,
          mimetype,
          alias: $filename,
          partner: this.context.partner._id,
          owner: this.context.user._id,
          uploadedBy: this.context.user._id,
          size: fileStats.size,
          hash: Hash(web_link),
          link: web_link,
          path: virtualPath,
          uploadContext: uploadContext,
          public: false,
          published: false,
        };

        if (args.catalog === true) {
          const savedDocument = new ReactoryFileModel(reactoryFile);

          savedDocument
            .save()
            .then(() => {
              logger.debug(`SAVING FILE:: DONE ${filename} --> CATALOGGING`);
              resolve(savedDocument);
            })
            .catch((err) => {
              reject(err);
            });
        } else {
          //if we
          resolve(reactoryFile);
        }
      };

      // Generate path where the file will be saved.
      // the default location.

      logger.debug(`SAVING FILE:: ${filename} --> ${physicalPath}`);

      //@ts-ignore
      const diskWriterStream: NodeJS.WriteStream =
        fs.createWriteStream(phyicalFilePath);
      diskWriterStream.on("error", handleStreamError);

      // Validate image after it is successfully saved to disk.
      diskWriterStream.on("finish", catalogFile);

      // Save file to disk.
      logger.debug(
        `ReactoryFileServer.uploadFile() ${filename} ==> starting pipe 🚰`
      );
      stream.pipe(diskWriterStream);
    });
  };

  catalogFile = async (
    filename: string,
    mimetype: string,
    alias?: string,
    context?: string,
    partner?: Reactory.Models.IReactoryClient,
    owner?: Reactory.Models.IUser,
    id?: string
  ): Promise<Reactory.Models.IReactoryFileModel> => {
    // Check if image is valid

    if (fs.existsSync(filename) === false) {
      return null;
    }

    const fileStats: fs.Stats = fs.statSync(filename);
    this.context.log(
      `catatlogFile(filenmae: ${filename}, ${mimetype}) ${fileStats} ${fileStats.size} --> CATALOGGING`
    );

    const link = safeCDNUrl(filename.replace(`${APP_DATA_ROOT}/`, ''));
    const _id: ObjectId = id ? ObjectId.createFromHexString(id) : new ObjectId();
    const $filename = path.basename(filename);
    const $path = filename
      .replace(APP_DATA_ROOT, "")
      .replace(path.basename(alias), "");

    const reactoryFileModel = new ReactoryFileModel({
      _id,
      id: _id,
      filename: $filename,
      mimetype,
      alias: alias || $filename,
      partner: partner ? partner._id : this.context.partner?._id,
      owner: owner ? owner._id : this.context.user?._id,
      uploadedBy: owner ? owner._id : this.context.user?._id,
      size: fileStats.size,
      hash: Hash(link),
      link: link,
      path: $path,
      uploadContext: context || "system::catalog",
      public: false,
      deleted: false,
      published: false,
    });

    await reactoryFileModel.save().then();

    return reactoryFileModel;
  };

  /**
   * Delete a file from disk. ADMIN and DEVELOPER may delete any file; everybody
   * else only their own (owner/uploader). The owner test used to be a `@roles`
   * template over `arguments[0].owner._id`, which could never pass — see
   * getFileModel — so only ADMIN/DEVELOPER got through. It is checked here now.
   */
  @roles(["ADMIN", "DEVELOPER", "USER"])
  deleteFile(fileModel: Reactory.Models.IReactoryFileModel): boolean {
    if (this.isAdmin() === false && this.isDeveloper() === false && this.isFileOwner(fileModel) === false) {
      throw new InsufficientPermissions(
        `User [${this.callerId() ?? 'anonymous'}] does not have permissions to execute deleteFile`,
        {}
      );
    }
    let filepath = path.join(APP_DATA_ROOT, fileModel.path, fileModel.filename);
    if (fs.existsSync(filepath) === true) fs.unlinkSync(filepath);

    return fs.existsSync(filepath) === false;
  }
}

export const ReactoryFileServiceDefinition: Reactory.Service.IReactoryServiceDefinition<ReactoryFileService> =
  {
    id: "core.ReactoryFileService@1.0.0",
    name: "Reactory File Service",
    nameSpace: "core",
    version: "1.0.0",
    description:
      "Default File Service for downloading and managing ReactoryFile cache and temporary files.",
    dependencies: [],
    serviceType: "file",
    service: (props: Reactory.Service.IReactoryServiceProps, context: any) => {
      return new ReactoryFileService(props, context);
    },
  };

export default ReactoryFileServiceDefinition;
