/**
 * write_file 工具 - 创建新文件或完全覆盖已有文件
 *
 * 与 edit_file 的分工：
 * - write_file：全新写入或整文件覆盖（requiresConfirmation=true，覆盖会丢数据，必须用户确认）
 * - edit_file：局部搜索替换，保留文件其余内容不变
 *
 * 安全设计：自动创建父目录（mkdir -p），但仍需 PathGuard 校验不逃逸出项目，
 * 且不得写入 `.agent/`（工具维护的状态目录）。
 */

import Type from 'typebox';
import { BaseTool } from '../base.js';
import type { ToolResult, ToolContext } from '../../types.js';
import { PathGuard, PathGuardError } from '../support/PathGuard.js';
import { FsService } from '../support/FsService.js';
import { FileRevisionTracker, formatConflict } from '../support/FileRevisionTracker.js';

/** 参数 schema：唯一事实来源 */
const writeFileParams = Type.Object({
  file_path: Type.String({ minLength: 1, description: '相对项目根目录的文件路径' }),
  content: Type.String({ description: '要写入的文件内容' }),
});

export class WriteFileTool extends BaseTool<typeof writeFileParams> {
  name = 'write_file';
  description = '创建新文件或完全覆盖已有文件。会自动创建不存在的父目录。';
  readonly parameters = writeFileParams;
  /** 整文件覆盖是高危操作，必须用户确认 */
  requiresConfirmation = true;
  readOnly = false;
  destructive = false;
  network = false;
  abortMode: 'race' | 'self' = 'race';
  maxResultSizeChars = 100_000;
  truncate: 'head' | 'tail' = 'head';

  /** 路径安全校验（防逃逸、防符号链接穿越） */
  private pathGuard: PathGuard;
  /** 底层文件操作封装 */
  private fsService: FsService;

  constructor(
    projectPath: string,
    private readonly revisions: FileRevisionTracker = new FileRevisionTracker(),
  ) {
    super();
    this.pathGuard = new PathGuard(projectPath);
    this.fsService = new FsService(projectPath);
  }

  protected async run(
    params: Type.Static<typeof writeFileParams>,
    _context: ToolContext,
  ): Promise<ToolResult> {
    const { file_path: filePath, content } = params;

    // 校验路径
    let absPath: string;
    try {
      absPath = await this.pathGuard.resolveAndValidate(filePath, { write: true });
    } catch (err) {
      return this.error((err as PathGuardError).message);
    }

    // 写前冲突检测：读取后文件被外部修改则中止，避免静默覆盖
    const conflict = await this.revisions.check(absPath);
    if (conflict) return this.error(formatConflict(conflict));

    // 写入文件
    try {
      await this.fsService.writeFile(absPath, content);
    } catch (err) {
      return this.error(`写入文件失败: ${(err as Error).message}`);
    }

    // 刷新基线：自身写入之后的 mtime 不能被视为外部修改
    await this.revisions.record(absPath, content);

    return this.success(`文件已写入: ${filePath}`);
  }
}
