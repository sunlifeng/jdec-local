# PoC 自测脚本

三个可在本机直接运行的自测脚本，均**复用生产代码**（真实 `jar.ts` / `decompile.ts` / `web/server.ts` / `index.html`），复现审计报告中的高危项。

| 脚本 | 验证项 | 运行 |
|---|---|---|
| `poc-1-zipslip.ts` | 反编译恶意 JAR → 越界任意文件写入 | `npx tsx poc/poc-1-zipslip.ts` |
| `poc-2-xss.ts` | `esc()` 不转义引号 → onclick JS/属性注入 | `npx tsx poc/poc-2-xss.ts` |
| `poc-3-cors-fileread.ts` | 未鉴权 + CORS `*` → 任意本地文件跨域读取 | `npx tsx poc/poc-3-cors-fileread.ts` |

安全说明：
- 脚本只在本机 `%TEMP%` 下的受控目录写临时标记文件，并在结束前清理，不触碰业务数据。
- PoC 1 需要 `engines/*.jar` 已存在（写文件发生在 spawn java 之前，即使无 Java 也能触发写入；检测到引擎缺失会提示）。
- PoC 3 读取的只是自己创建的临时文本文件，仅用于证明“任意路径可读 + 响应可跨域读取”。

修复后的回归判定：
- PoC 1：输出应变为 `NOT TRIGGERED`（且 `%TEMP%\jdec-slip-poc` 不存在）。
- PoC 2：两个输出均应变为 `no`（esc 转义引号后）。
- PoC 3：`ACAO:* ? no` 或 `CONFIRMED` 变为 `no`（鉴权/token 拦截后 open 返回 401）。
