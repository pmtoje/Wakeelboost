import net from "node:net";
import { config, assertNotProduction } from "../config";

export interface ScanResult {
  clean: boolean;
  detail: string;
  /** True when scanning was intentionally skipped (e.g. SCANNER_DRIVER=defer); leave in quarantine for the worker. */
  deferred?: boolean;
}
export interface Scanner {
  readonly name: string;
  scan(data: Buffer): Promise<ScanResult>;
  /** Scanners that judge the stored object itself (S3 + GuardDuty) instead of its bytes. */
  scanStored?(key: string, uploadedAt: Date, now: Date): Promise<ScanResult>;
}

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

/** DEVELOPMENT ADAPTER: only detects the EICAR test signature. Blocked in production. */
class DevScanner implements Scanner {
  readonly name = "dev-signature-scanner (development adapter)";
  async scan(data: Buffer): Promise<ScanResult> {
    assertNotProduction("Development malware scanner");
    if (data.includes(Buffer.from(EICAR))) return { clean: false, detail: "EICAR test signature detected" };
    return { clean: true, detail: "dev scanner: no signature found" };
  }
}

/** ClamAV clamd INSTREAM adapter. */
class ClamdScanner implements Scanner {
  readonly name = "clamd";
  scan(data: Buffer): Promise<ScanResult> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(config.clamd);
      let out = "";
      sock.setTimeout(30000, () => sock.destroy(new Error("clamd timeout")));
      sock.on("error", reject);
      sock.on("data", (c) => (out += c.toString()));
      sock.on("end", () => {
        const res = out.replace(/\0/g, "").trim();
        if (/OK$/.test(res)) resolve({ clean: true, detail: res });
        else if (/FOUND$/.test(res)) resolve({ clean: false, detail: res });
        else reject(new Error(`clamd: ${res}`));
      });
      sock.on("connect", () => {
        sock.write("zINSTREAM\0");
        for (let i = 0; i < data.length; i += 64 * 1024) {
          const chunk = data.subarray(i, i + 64 * 1024);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          sock.write(len);
          sock.write(chunk);
        }
        sock.end(Buffer.alloc(4));
      });
    });
  }
}

/**
 * Defers scanning to the background worker. Use on web nodes that cannot reach clamd
 * (e.g. Vercel): uploads are accepted into quarantine and the worker on another host scans them.
 * Must NOT be used by the worker itself, or nothing would ever leave quarantine.
 */
class DeferredScanner implements Scanner {
  readonly name = "defer (scan on background worker)";
  async scan(): Promise<ScanResult> {
    return { clean: false, deferred: true, detail: "Scan deferred to the background worker." };
  }
}

/** The object tag Amazon GuardDuty Malware Protection for S3 writes on every object it scans. */
export const GUARDDUTY_TAG = "GuardDutyMalwareScanStatus";
/** After this long without a scan result, the file's note tells the administrator what to check. */
export const GUARDDUTY_OVERDUE_MS = 15 * 60_000;

/**
 * Amazon GuardDuty Malware Protection for S3. AWS scans each upload in the bucket and tags it with
 * GuardDutyMalwareScanStatus; this scanner reads that tag (no file bytes are downloaded):
 *   NO_THREATS_FOUND                    -> clean, released to staff
 *   THREATS_FOUND                       -> rejected (deleted, audited)
 *   UNSUPPORTED / ACCESS_DENIED / FAILED -> rejected: AWS could not check the file, so it is never
 *                                          released unscanned; the uploader is told why
 *   no tag yet                          -> stays in quarantine until AWS has scanned it
 */
export class GuardDutyS3Scanner implements Scanner {
  readonly name = "s3-guardduty";
  constructor(private readonly readTags: (key: string) => Promise<Record<string, string>> = s3ObjectTags) {}
  async scan(): Promise<ScanResult> {
    throw new Error("SCANNER_DRIVER=s3-guardduty scans stored S3 objects only.");
  }
  async scanStored(key: string, uploadedAt: Date, now: Date): Promise<ScanResult> {
    const status = (await this.readTags(key))[GUARDDUTY_TAG];
    if (!status) {
      const overdue = now.getTime() - uploadedAt.getTime() > GUARDDUTY_OVERDUE_MS;
      return {
        clean: false,
        deferred: true,
        detail: overdue
          ? "Not scanned by AWS GuardDuty after 15 minutes. An administrator should check that Malware Protection for S3 is switched on for the bucket's quarantine/ folder."
          : "Waiting for the AWS GuardDuty malware scan.",
      };
    }
    if (status === "NO_THREATS_FOUND") return { clean: true, detail: "AWS GuardDuty: no threats found" };
    if (status === "THREATS_FOUND") return { clean: false, detail: "AWS GuardDuty: threats found" };
    if (status === "UNSUPPORTED")
      return { clean: false, detail: "AWS GuardDuty could not scan this file (for example it is password-protected or too large). Upload a version without a password." };
    return { clean: false, detail: `AWS GuardDuty could not scan this file (${status.replace(/[^A-Z_]/g, "").slice(0, 40)}). Ask an administrator to check GuardDuty's access to the bucket, then upload it again.` };
  }
}

async function s3ObjectTags(key: string): Promise<Record<string, string>> {
  const m = await import("@aws-sdk/client-s3");
  const c = new m.S3Client({ region: config.s3.region, endpoint: config.s3.endpoint, forcePathStyle: config.s3.forcePathStyle });
  const r = await c.send(new m.GetObjectTaggingCommand({ Bucket: config.s3.bucket, Key: key }));
  return Object.fromEntries((r.TagSet ?? []).map((t) => [t.Key ?? "", t.Value ?? ""]));
}

let scanner: Scanner | null = null;
/** Tests only: replace the scanner (null restores the configured one). */
export function setDocumentScanner(s: Scanner | null) {
  scanner = s;
}
export function documentScanner(): Scanner {
  if (!scanner) {
    if (config.scannerDriver === "s3-guardduty") {
      if (config.storageDriver !== "s3") throw new Error("SCANNER_DRIVER=s3-guardduty needs STORAGE_DRIVER=s3.");
      scanner = new GuardDutyS3Scanner();
    } else if (config.scannerDriver === "clamd") scanner = new ClamdScanner();
    else if (config.scannerDriver === "defer") scanner = new DeferredScanner();
    else scanner = new DevScanner();
  }
  return scanner;
}

/** Validates upload type by extension + magic bytes. Returns the canonical MIME type. */
export function sniffAllowedType(filename: string, data: Buffer): string | null {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  const head = data.subarray(0, 8);
  const isPdf = head.subarray(0, 5).toString("latin1") === "%PDF-";
  const isPng = head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  switch (ext) {
    case "pdf":
      return isPdf ? "application/pdf" : null;
    case "png":
      return isPng ? "image/png" : null;
    case "jpg":
    case "jpeg":
      return isJpg ? "image/jpeg" : null;
    case "docx":
      return isZip ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : null;
    case "xlsx":
      return isZip ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : null;
    default:
      return null;
  }
}
export const ALLOWED_EXTENSIONS = ["pdf", "png", "jpg", "jpeg", "docx", "xlsx"];
