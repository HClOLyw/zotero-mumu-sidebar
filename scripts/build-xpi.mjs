import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ADDON_DIR = path.join(ROOT, "addon");
const DIST_DIR = path.join(ROOT, "dist");
const OUT_XPI = path.join(DIST_DIR, "zotero-mumu-sidebar.xpi");

fs.mkdirSync(DIST_DIR, { recursive: true });
if (fs.existsSync(OUT_XPI)) fs.unlinkSync(OUT_XPI);

// 使用 .NET System.IO.Compression.ZipFile 打包标准无 DataDescriptor 的 ZIP（全部正斜杠路径）
const psQuote = (p) => `'${p.replace(/'/g, "''")}'`;
const psScript = `
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$src = ${psQuote(ADDON_DIR)}
$dst = ${psQuote(OUT_XPI)}
$zip = [System.IO.Compression.ZipFile]::Open($dst, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -Path $src -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($src.Length + 1).Replace('\\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $zip.Dispose()
}
`;

execFileSync("powershell", ["-NoProfile", "-Command", psScript], { stdio: "inherit" });
const stat = fs.statSync(OUT_XPI);
console.log(`Built ${OUT_XPI} (${stat.size} bytes)`);
