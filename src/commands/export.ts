import { exportIdentity } from "../export.js";
import { AgentIdentityError } from "../errors.js";

export async function run(argv: string[]): Promise<number> {
  const positional: string[] = [];
  let outDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--out") {
      outDir = argv[++i];
      if (outDir === undefined) {
        throw new AgentIdentityError("INVALID_ARGS", "--out 需要参数");
      }
    } else if (a.startsWith("--")) {
      throw new AgentIdentityError("INVALID_ARGS", `未知参数: ${a}`);
    } else {
      positional.push(a);
    }
  }
  if (positional.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "用法: wakefile export <id> [--out <dir>]（--out 为父目录，实际导出到 <dir>/<id>-identity/）"
    );
  }

  const result = exportIdentity(positional[0] as string, outDir ? { outDir } : {});
  console.log(`已导出: ${result.packageDir}`);
  console.log(`文件数: ${result.fileCount}`);
  console.log(`identity_uid: ${result.manifest.identity_uid}`);
  for (const f of result.manifest.files) {
    console.log(`  ${f.path}\t${f.bytes}B\tsha256=${f.sha256.slice(0, 12)}…`);
  }
  return 0;
}
