import { sendJson, serviceRoleHeaders } from "./http.mts";
import type { ExportJobRow } from "./export-jobs.mts";

type ExportJobOwner = Pick<ExportJobRow, "id" | "organization_id" | "audience" | "export_type"> & {
  worker_lease_owner: string | null;
};

async function callJobRpc<T>(url: string, key: string, name: string, body: Record<string, unknown>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await sendJson<T>(`${url}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: serviceRoleHeaders(key),
        body: JSON.stringify(body),
        timeoutMs: 10_000,
      });
    } catch (error) {
      // PostgreSQL rolled back a busy statement. Other transport failures
      // may have committed, so avoid replaying a claim or finalization.
      if (!(error && typeof error === "object" && "code" in error && error.code === "55P03") || attempt === 4) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

export async function claimPriceExportJob(
  url: string,
  key: string,
  job: Pick<ExportJobOwner, "id" | "organization_id" | "audience" | "export_type">,
) {
  const rows = await callJobRpc<Array<ExportJobRow & ExportJobOwner>>(url, key, "claim_price_export_job", {
    p_organization_id: job.organization_id,
    p_job_id: job.id,
    p_expected_audience: job.audience,
    p_expected_export_type: job.export_type,
  });
  if (!rows.length) return null;
  const owner = rows[0].worker_lease_owner;
  if (!owner) throw new Error("PRICE_EXPORT_CLAIM_INVALID");
  return {
    owner,
    patch: async (values: Partial<ExportJobRow> = {}) => {
      const updated = await callJobRpc<ExportJobRow[]>(url, key, "patch_price_export_job", {
        p_organization_id: job.organization_id,
        p_job_id: job.id,
        p_owner_token: owner,
        p_patch: values,
      });
      if (!updated.length) throw new Error("PRICE_EXPORT_LEASE_LOST");
    },
  };
}

export function startPriceExportHeartbeat(renew: () => Promise<void>) {
  let pending: Promise<void> | null = null;
  let ownershipLost = false;
  const timer = setInterval(() => {
    if (pending || ownershipLost) return;
    pending = renew().catch((error) => {
      if (error instanceof Error && error.message === "PRICE_EXPORT_LEASE_LOST") ownershipLost = true;
      else console.warn("PRICE_EXPORT_HEARTBEAT_RETRY");
    }).finally(() => { pending = null; });
  }, 30_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    if (pending) await pending;
    if (ownershipLost) throw new Error("PRICE_EXPORT_LEASE_LOST");
  };
}
