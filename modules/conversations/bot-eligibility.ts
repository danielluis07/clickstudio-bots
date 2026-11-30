import { sql } from "drizzle-orm";
import { channel, contact, conversation, organization } from "@/db/schema";

// Whether anything can be sent to the Conversation's Contact. One whose BSUID
// moved to another Contact, and who never had a phone, has no address left
// (ADR 0013). The subquery's own `contact` shadows any joined one.
export const contactReachable = sql<boolean>`exists(select 1 from ${contact}
  where ${contact.id} = ${conversation.contactId}
  and (${contact.phone} is not null or ${contact.bsuid} is not null))`;

// The Bot may reply in a Conversation only while it owns it and its Channel is
// activated, unpaused, subscribed and healthy, and its Contact can be reached. The reply gate reads this and
// the reservation fences on it, so both always agree. An unhealthy Channel
// leaves its Conversations with the Bot, which resumes once it is healthy:
// Members could not send from it either (#145). A Suspended Tenant (billing)
// also keeps its Conversations with the Bot until the suspension is lifted.
// Only the Bot sees suspension: `activeTenant` (channels) ignores it, so
// Members of a Suspended Tenant still send from its Channel.
export const botEligible = sql`(${conversation.owner} = 'bot' and ${contactReachable} and exists(
  select 1 from ${channel} where ${channel.id} = ${conversation.channelId}
  and ${channel.botEnabled} and not ${channel.botPaused} and ${channel.subscriptionStatus} = 'subscribed'
  and ${channel.health} = 'healthy'
  and exists(select 1 from ${organization} where ${organization.id} = ${channel.tenantId}
    and ${organization.canceledAt} is null and ${organization.suspendedAt} is null)
))`;
