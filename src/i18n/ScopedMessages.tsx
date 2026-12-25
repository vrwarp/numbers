import { getMessages } from "next-intl/server";
import { SCOPED_MESSAGES, pickMessages, type MessageScope } from "./client-messages";
import MergeMessages from "./MergeMessages";

/** Delivers one scope's extra namespaces to the client components inside it. */
export default async function ScopedMessages({
  scope,
  children,
}: {
  scope: MessageScope;
  children: React.ReactNode;
}) {
  const messages = pickMessages(await getMessages(), SCOPED_MESSAGES[scope]);
  return <MergeMessages messages={messages}>{children}</MergeMessages>;
}
