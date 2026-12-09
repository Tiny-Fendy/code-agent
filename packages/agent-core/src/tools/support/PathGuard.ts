/**
 * 路径安全守卫
 *
 * 所有文件操作都必须经过 PathGuard 校验，确保：
 * 1. 路径不能逃出项目根目录（防路径穿越）
 * 2. 符号链接不能指向项目外
 * 3. 禁止访问 .git 目录（读写皆禁）
 * 4. 禁止写入 .agent 目录（工具维护的状态目录，模型只读）
 */

import path from 'node:path';
import { nodeRealPathPort } from './realPathPort.js';
import type { RealPathPort } from './realPathPort.js';
import type { PathGuardErrorCode } from '../../errors/codes.js';

/** 受保护目录的访问语义 */
export interface PathAccessOptions {
  /** 本次操作是否会写入（写操作额外拦截 `.agent`） */
  write?: boolean;
}

export class PathGuardError extends Error {
  constructor(
    readonly code: PathGuardErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PathGuardError';
  }
}

export class PathGuard {
  private readonly projectRoot: string;
  private readonly realPath: RealPathPort;

  constructor(projectRoot: string, realPath: RealPathPort = nodeRealPathPort) {
    this.realPath = realPath;
    const absRoot = path.resolve(projectRoot);
    // 项目根也必须归一化：否则目标路径 realpath 后（如 /var/folders → /private/var/folders）
    // 与未解析的根前缀比对会误判为符号链接逃逸
    try {
      this.projectRoot = this.realPath.realpathSync(absRoot);
    } catch {
      this.projectRoot = absRoot; // 根目录尚不存在时退回 resolve 结果
    }
  }

  /**
   * 解析并校验路径
   * @param relativePath 相对项目根目录的路径
   * @param options 访问语义；写操作会额外拦截 `.agent`
   * @returns 安全的绝对路径
   * @throws PathGuardError 路径不安全时抛出
   */
  async resolveAndValidate(
    relativePath: string,
    options: PathAccessOptions = {},
  ): Promise<string> {
    if (!relativePath || typeof relativePath !== 'string') {
      throw new PathGuardError('path_invalid', '路径不能为空');
    }

    // 解析为绝对路径
    const absPath = path.resolve(this.projectRoot, relativePath);

    // 检查是否在项目根目录内
    if (!this.isWithinProject(absPath)) {
      throw new PathGuardError('path_out_of_root', `路径 "${relativePath}" 超出项目目录范围`);
    }

    // 受保护目录：.git 读写皆禁，.agent 仅拒绝写入
    this.assertNotProtected(absPath, options.write);

    // 如果路径存在，解析符号链接后再次校验
    try {
      const realPath = await this.realPath.realpath(absPath);
      if (!this.isWithinProject(realPath)) {
        throw new PathGuardError('path_symlink_escape', `路径 "${relativePath}" 的符号链接指向项目外`);
      }
      // 符号链接可能指向受保护目录，按真实路径再判一次
      this.assertNotProtected(realPath, options.write);
      return realPath;
    } catch (err) {
      // 路径不存在时（写文件场景），用父目录校验
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        const parentDir = path.dirname(absPath);
        // 如果父目录存在，解析它的真实路径
        try {
          const realParent = await this.realPath.realpath(parentDir);
          if (!this.isWithinProject(realParent)) {
            throw new PathGuardError('path_symlink_escape', `路径 "${relativePath}" 的父目录指向项目外`);
          }
          this.assertNotProtected(realParent, options.write);
        } catch (parentErr) {
          // 父目录也不存在时返回解析路径（根内与受保护校验已在上面完成）；
          // 父目录校验自身抛出的拒绝必须透传，不能被吞掉
          if (parentErr instanceof PathGuardError) {
            throw parentErr;
          }
        }
        return absPath;
      }
      // 其他错误重新抛出
      throw err;
    }
  }

  /** 检查路径是否在项目根目录内 */
  private isWithinProject(absPath: string): boolean {
    const normalizedRoot = this.projectRoot + path.sep;
    return absPath === this.projectRoot || absPath.startsWith(normalizedRoot);
  }

  /** 受保护目录拦截：`.git` 读写皆禁；`.agent` 仅拒写 */
  private assertNotProtected(absPath: string, write = false): void {
    if (this.isUnder(absPath, '.git')) {
      throw new PathGuardError('path_git_denied', '禁止访问 .git 目录');
    }
    if (write && this.isUnder(absPath, '.agent')) {
      throw new PathGuardError('path_agent_denied', '禁止写入 .agent 目录（工具维护的状态目录）');
    }
  }

  /** 判断路径是否落在项目根下的某个目录内 */
  private isUnder(absPath: string, dirName: string): boolean {
    const dir = path.join(this.projectRoot, dirName);
    const normalizedDir = dir + path.sep;
    return absPath === dir || absPath.startsWith(normalizedDir);
  }

  /** 获取项目根目录 */
  getProjectRoot(): string {
    return this.projectRoot;
  }
}
