import { redirect } from "next/navigation";
import { currentUserId, signInPath } from "@/auth";
import FinanceQueue from "@/components/esign/FinanceQueue";
import ScopedMessages from "@/i18n/ScopedMessages";

export const dynamic = "force-dynamic";

export default async function FinancePage() {
  const userId = await currentUserId();
  if (!userId) redirect(signInPath("/finance"));
  return (
    <ScopedMessages scope="/finance">
      <FinanceQueue />
    </ScopedMessages>
  );
}
