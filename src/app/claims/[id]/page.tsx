import { redirect } from "next/navigation";
import { currentUser, currentUserId, signInPath } from "@/auth";
import ReviewClaim from "@/components/ReviewClaim";
import ScopedMessages from "@/i18n/ScopedMessages";

export const dynamic = "force-dynamic";

export default async function ClaimDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId();
  const { id } = await params;
  if (!userId) redirect(signInPath(`/claims/${id}`));
  // The PDF gate refuses a blank payee (name/address print on the form), so
  // the review screen needs to know up front whether to surface the fix-it
  // banner instead of a dead disabled button.
  const user = await currentUser(); // shared with the layout's read of the same row
  const profileComplete = !!user?.fullName?.trim() && !!user?.mailingAddress?.trim();
  return (
    <ScopedMessages scope="/claims/[id]">
      <ReviewClaim claimId={id} profileComplete={profileComplete} />
    </ScopedMessages>
  );
}
