import "dotenv/config";
import { ensureARecord } from "../utils/dnsProvider";
import { provisionDomain } from "../utils/pleskClient";
import { isValidSubdomainLabel } from "../utils/subdomainAvailability";

async function main() {
  const label = (process.argv[2] || "lamada").trim().toLowerCase();
  const domainId = Number(process.argv[3] || 19);
  const rootZone = (process.env.ROOT_ZONE || "keeto.org").trim().toLowerCase();
  const fullDomain = `${label}.${rootZone}`;

  if (!isValidSubdomainLabel(label)) {
    console.error(`❌ Invalid subdomain label: "${label}"`);
    process.exit(1);
  }

  console.log(`🔄 Provisioning subdomain "${fullDomain}" (skipping DB checks)...`);

  // 1. Ensure DNS A record
  const dnsResult = await ensureARecord(label);
  console.log(`📡 DNS A record status:`, dnsResult);

  // 2. Run Plesk provisioning directly
  console.log(`🚀 Running Plesk provisioning for ${fullDomain} (domainId=${domainId})...`);
  const result = await provisionDomain(domainId, fullDomain, "subdomain", null);

  if (result.success) {
    console.log(`🎉 SUCCESS! ${fullDomain} is provisioned in Plesk and SSL is active.`);
    process.exit(0);
  } else {
    console.error(`❌ Provisioning stopped at step "${result.step}": ${result.error}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("❌ Unexpected error:", err);
  process.exit(1);
});
