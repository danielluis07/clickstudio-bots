import { RestrictedChannelRow } from "@/components/admin/restricted-channel-row";
import {
  Table,
  TableBody,
  TableCaption,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { channelRestrictions } from "@/server/services";

// Nothing when no Channel has a restriction without an end.
export async function RestrictedChannels({ actorId }: { actorId: string }) {
  const restricted = await channelRestrictions.list(actorId);
  if (!restricted.ok || restricted.channels.length === 0) return null;

  return (
    <section aria-labelledby="canais-restringidos" className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h2 id="canais-restringidos" className="text-xl font-semibold">
          Canais restringidos sem data de término
        </h2>
        <p className="text-muted-foreground">
          A Meta restringiu as respostas destes números e não informou até quando, por isso a
          restrição não termina sozinha aqui. Confirme no Gerenciador do WhatsApp que ela acabou
          antes de encerrá-la. Depois disso, o Bot volta a responder na hora.
        </p>
      </div>
      <Table>
        <TableCaption>Canais que aguardam o fim de uma restrição da Meta.</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead>Negócio</TableHead>
            <TableHead>Número</TableHead>
            <TableHead>Restringido desde</TableHead>
            <TableHead>Restrição</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {restricted.channels.map((channel) => (
            <RestrictedChannelRow key={channel.tenantId} channel={channel} />
          ))}
        </TableBody>
      </Table>
    </section>
  );
}
