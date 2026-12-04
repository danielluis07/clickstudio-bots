// Contacts, their Conversations with a Tenant on one Channel, and the
// messages in them.
export {
  createMemberAlerts,
  pruneAlerts,
  type AlertKind,
  type MemberAlerts,
} from "@/modules/conversations/alerts";
export {
  createMemberAlertPreferences,
  defaultAlertPreferences,
  type AlertPreferences,
  type MemberAlertPreferences,
  type MessageAlertLevel,
} from "@/modules/conversations/alert-preferences";
export { botLeaseMs } from "@/modules/conversations/bot-lease";
export {
  listStrandedBotConversations,
  recoverStaleBotTurns,
} from "@/modules/conversations/bot-recovery";
export {
  countContactBotReplies,
  countPendingBotReplies,
} from "@/modules/conversations/bot-reservation";
export {
  hasUnansweredContactMessages,
  readBotEligibility,
  runBotTurn,
  type BotTurnDependencies,
  type BotTurnMessage,
  type BotTurnSnapshot,
  type LiveBotTurn,
} from "@/modules/conversations/bot-turns";
export {
  createContactDeletion,
  deleteContact,
  recordContactBsuid,
  type ContactDeletion,
} from "@/modules/conversations/contact-deletion";
export {
  contactDetailFields,
  contactDetailLimits,
  contactDetailSchemas,
  noContactDetails,
  type ContactDetailField,
  type ContactDetails,
} from "@/modules/conversations/contact-details";
export {
  readConversationContactDetails,
  recordAppContact,
  saveCapturedContactDetails,
  updateContactDetails,
  type AppContact,
} from "@/modules/conversations/contacts";
export { recordNumberChange, type NumberChange } from "@/modules/conversations/number-changes";
export { recordMessageChange, type MessageChange } from "@/modules/conversations/changes";
export {
  recordMessageEcho,
  recordSentWamid,
  type EchoClassification,
  type MessageEcho,
} from "@/modules/conversations/echoes";
export {
  createHandoffControls,
  handOffAndNotify,
  returnQuietHandoffs,
  type BotReturnTrigger,
  type ConversationHandoffReason,
  type ConversationPendingHandoff,
  type HandoffControls,
} from "@/modules/conversations/handoff";
export { recordImportedHistory, type ImportedHistory } from "@/modules/conversations/history";
export {
  recordInboundMessage,
  recordInboundTextMessage,
  type InboundMessage,
  type InboundTextMessage,
} from "@/modules/conversations/inbound";
export {
  createReplyService,
  type DashboardReply,
  type ReplyService,
} from "@/modules/conversations/replies";
export {
  failUnansweredReplies,
  replyAnswerDeadlineMs,
} from "@/modules/conversations/reply-recovery";
export { createConversationRepository } from "@/modules/conversations/repository";
export {
  createConversationStats,
  defaultStatsPeriod,
  statsPeriods,
  type ConversationStats,
  type ConversationStatsDependencies,
  type ConversationStatsReader,
  type DailyConversations,
  type HourlyContactMessages,
  type RecentHandoff,
  type StatsPeriod,
} from "@/modules/conversations/stats";
export {
  pruneEarlyMessageStatuses,
  recordMessageStatus,
  type MessageStatusUpdate,
} from "@/modules/conversations/statuses";
export type { ContactRecipient, WhatsAppSender } from "@/modules/conversations/whatsapp-sender";
