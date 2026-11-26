import { redirect } from "next/navigation";

export default function SuppressionRedirectPage() {
    redirect("/dashboard/settings/suppression");
}
