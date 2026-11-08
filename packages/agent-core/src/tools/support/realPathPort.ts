import { promises as fs, realpathSync } from 'node:fs';

/**
 * 真实路径解析端口
 *
 * PathGuard 只依赖本接口，不直接触碰 `node:fs`；
 * 默认适配器在 Node 宿主使用，测试可注入假实现验证逃逸判定。
 */

export interface RealPathPort {
  /** 解析路径的真实路径（不存在时抛 ENOENT） */
  realpath(p: string): Promise<string>;
  /** 同步解析（构造期归一化项目根） */
  realpathSync(p: string): string;
}

/** Node.js 默认适配器 */
export const nodeRealPathPort: RealPathPort = {
  realpath: (p) => fs.realpath(p),
  realpathSync: (p) => realpathSync(p),
};
