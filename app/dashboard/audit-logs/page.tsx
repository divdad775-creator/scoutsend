import { redirect } from "next/navigation";

export default function AuditLogsRedirectPage() {
    redirect("/dashboard/settings/audit-logs");
}
