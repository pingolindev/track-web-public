/*
 * Copyright (c) 2026 Pingolin LLC
 * This file is part of Pingolin Track.
 *
 * Pingolin Track is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Pingolin Track is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Pingolin Track. If not, see <https://www.gnu.org/licenses/>.
 */

import { Show, For, createSignal, createResource } from 'solid-js';
import { apiGet } from '../lib/apiClient';
import { useI18n } from '../lib/i18n';
import Dialog from './Dialog';

/**
 * The just-in-time location notice: the web's copy of the one the phones show.
 *
 * A notice before collection, naming what leaves the device, the recipients
 * (circle members and vendors), the purposes, the retention and the controls.
 *
 * A browser uploads no location, but it can join a circle. A circle joined here
 * with no consent row is a membership the server refuses locations for from
 * every other device the person owns, silently, under `required` enforcement.
 * Without the notice here, a click in a browser could freeze a phone out of a
 * circle with nothing on either screen to say why.
 *
 * It is a gate, not a notice-after-the-fact: the caller must not touch the
 * circle until this resolves. Declining leaves the invite exactly as it was.
 *
 * Agreeing is joining, or creating: the main button says so ("Join and share
 * my location" / "Create and share my location") and the caller sends the
 * grant with the accept or the create, in one request. Anything else joins or
 * creates nothing.
 *
 * The buttons name the sharing, as on both phones. A browser shares no
 * location, but a join made here starts the person's phones sharing with the
 * circle at their next send, and on the protective reading of Quebec's
 * private-sector act (s. 8.1, the CAI's "geste positif") the act that turns a
 * location function on must name it. The line under the buttons
 * (`consent.browserNote`) says which device shares. The heading stays "Before
 * you join" / "Before you create", above the circle's name.
 *
 * The text is fetched. The server digests it into
 * `location_consents.notice_digest`, so rendering a local paraphrase would file a
 * record naming a text the reader never saw. `FALLBACKS` cover a failed fetch
 * only, and a consent given against one is still stamped with the server's digest.
 */

export interface LocationNotice {
  version: string;
  digest: string;
  text: string;
}

/**
 * The notice in each locale, for a failed fetch only: each the server's file for that language
 * (track-backend `services/location_notice_v1_8.md`, `location_notice_v1_8_<lang>.md`) as this modal renders it:
 * the front matter, the title and everything from `## The question` on dropped, each paragraph on one line. Its
 * version is the one a grant against it names. Kept in step with track-backend's `services/location_notice_v1_8.md`.
 */
const FALLBACKS: Record<string, { version: string; body: string }> = {
  en: {
    version: '1.8',
    body: `## What leaves your phone

Your position is encrypted on your phone before it goes anywhere. Travelling alongside, unencrypted: which device and which circle, a pseudonym for you, and which day it was.

## Who can read it

Everyone in this circle sees where you are now; if you're under 18, only the people in it you choose. They see where you've been only once you turn location history on, and someone who joins later sees that from the day they join, unless the person inviting them chooses to show them your history too.

## Who handles it on the way

Cloudflare carries the traffic and sees your IP address. Netcup hosts the servers, in Nuremberg. Apple and Google deliver the alerts and can see which circle one is about, never what it says. Pingolin LLC is based in the United States and our servers are in Germany, so authorities in either country may be able to obtain what we hold unencrypted.

## How long we keep it

Your history: two days on a free circle, a year on premium. Then it's deleted. The last location you shared is kept for up to 12 months.

## Stopping

Pause sharing whenever you like. Turn real-time sharing off and Track stops sending the circle your location: they may still see the last location you shared, and your history up to then if location history is on. While location history is off, your history is still kept, and turning it on shows them all of it, including the time it was off; if you're under 18, only what comes after you turn it on. We enforce both on our servers, not just in the app.

Sharing your location is part of being in a circle. You can pause it any time; to stop sharing for good, you leave the circle. As its owner, you delete it, or transfer ownership and then leave.`,
  },
  fr: {
    version: '1.8-fr',
    body: `## Ce qui quitte votre téléphone

Votre position est chiffrée sur votre téléphone avant d'aller où que ce soit. L'accompagnent, sans chiffrement : l'appareil et le cercle, un pseudonyme qui vous représente, et le jour.

## Qui peut la lire

Tous les membres de ce cercle voient où vous êtes maintenant; si vous avez moins de 18 ans, seulement les personnes que vous choisissez. Ces personnes ne voient les endroits où vous avez été que si vous activez l'historique des positions, et une personne qui rejoint le cercle plus tard ne les voit qu'à partir du jour où elle le rejoint, sauf si la personne qui l'invite choisit de lui montrer aussi votre historique.

## Qui la transporte

Cloudflare achemine le trafic et voit votre adresse IP. Netcup héberge les serveurs, à Nuremberg. Apple et Google acheminent les alertes et peuvent voir à quel cercle chacune se rapporte, jamais ce qu'elle dit. Pingolin LLC est établie aux États-Unis et nos serveurs sont en Allemagne : les autorités de l'un ou l'autre pays pourraient donc obtenir ce que nous détenons sans chiffrement.

## Combien de temps nous la gardons

Votre historique : deux jours dans un cercle gratuit, un an avec Premium. Il est ensuite supprimé. La dernière position que vous avez partagée est gardée jusqu'à 12 mois.

## Arrêter

Mettez le partage en pause quand vous voulez. Désactivez le partage en temps réel et Track cesse d'envoyer votre position au cercle : ses membres peuvent encore voir la dernière position que vous avez partagée, et votre historique jusque-là si l'historique des positions est activé. Tant que l'historique des positions est désactivé, votre historique est quand même gardé, et l'activer leur montre tout, y compris la période où il était désactivé; si vous avez moins de 18 ans, seulement ce qui vient après son activation. Nous appliquons ces deux règles sur nos serveurs, pas seulement dans l'application.

Partager votre position fait partie du fait d'être dans un cercle. Vous pouvez mettre le partage en pause à tout moment; pour arrêter de partager pour de bon, vous quittez le cercle. Si le cercle vous appartient, vous le supprimez, ou vous en transférez la propriété puis vous le quittez.`,
  },
  de: {
    version: '1.8-de',
    body: `## Was dein Smartphone verlässt

Dein Standort wird auf deinem Smartphone verschlüsselt, bevor er irgendwohin geht. Unverschlüsselt mitgeschickt werden: welches Gerät und welcher Kreis, ein Pseudonym für dich und welcher Tag es war.

## Wer ihn lesen kann

Alle in diesem Kreis sehen, wo du gerade bist; wenn du unter 18 bist, nur die, die du auswählst. Wo du warst, sehen sie erst, wenn du den Standortverlauf einschaltest, und wer später beitritt, sieht ihn ab dem Tag seines Beitritts, es sei denn, die Person, die ihn einlädt, entscheidet sich dafür, ihm auch deinen Verlauf zu zeigen.

## Wer unterwegs damit zu tun hat

Cloudflare leitet den Datenverkehr weiter und sieht deine IP-Adresse. Netcup hostet die Server in Nürnberg. Apple und Google stellen die Benachrichtigungen zu und können sehen, um welchen Kreis es geht, aber nie, was darin steht. Die Pingolin LLC hat ihren Sitz in den USA, und unsere Server stehen in Deutschland. Behörden beider Länder können daher möglicherweise erhalten, was wir unverschlüsselt speichern.

## Wie lange wir ihn aufbewahren

Dein Verlauf: zwei Tage in einem kostenlosen Kreis, ein Jahr mit Premium. Danach wird er gelöscht. Den letzten Standort, den du geteilt hast, bewahren wir bis zu 12 Monate auf.

## Aufhören

Pausiere das Teilen, wann immer du willst. Schalte das Echtzeit-Teilen aus, und Track schickt dem Kreis deinen Standort nicht mehr: Die Mitglieder sehen vielleicht noch den letzten Standort, den du geteilt hast, und deinen Verlauf bis dahin, wenn der Standortverlauf an ist. Solange der Standortverlauf aus ist, wird dein Verlauf trotzdem aufbewahrt, und wenn du ihn einschaltest, sehen sie alles, auch die Zeit, in der er aus war; wenn du unter 18 bist, nur das, was nach dem Einschalten kommt. Wir setzen beides auf unseren Servern durch, nicht nur in der App.

Deinen Standort zu teilen gehört dazu, in einem Kreis zu sein. Du kannst es jederzeit pausieren; um dauerhaft aufzuhören, verlässt du den Kreis. Als sein Eigentümer löschst du ihn oder übergibst die Eigentümerschaft und verlässt ihn dann.`,
  },
  es: {
    version: '1.8-es',
    body: `## Lo que sale de tu teléfono

Tu ubicación se cifra en tu teléfono antes de salir de él. Con ella viajan, sin cifrar: qué dispositivo y qué círculo, un seudónimo tuyo y qué día era.

## Quién puede leerla

Todos en este círculo ven dónde estás ahora; si tienes menos de 18 años, solo las personas del círculo que elijas. Ven dónde has estado solo cuando activas el historial de ubicación, y quien se una más tarde lo ve desde el día en que se une, salvo que la persona que lo invite decida mostrarle también tu historial.

## Quién interviene por el camino

Cloudflare transporta el tráfico y ve tu dirección IP. Netcup aloja los servidores, en Núremberg. Apple y Google entregan las alertas y pueden ver a qué círculo se refiere cada una, nunca lo que dice. Pingolin LLC tiene su sede en Estados Unidos y nuestros servidores están en Alemania, así que las autoridades de cualquiera de los dos países podrían obtener los datos sin cifrar que guardamos.

## Cuánto tiempo la guardamos

Tu historial: dos días en un círculo gratuito, un año con Premium. Después se elimina. La última ubicación que compartiste se guarda un máximo de 12 meses.

## Dejar de compartir

Pausa el uso compartido cuando quieras. Desactiva el uso compartido en tiempo real y Track deja de enviar tu ubicación al círculo: sus miembros pueden seguir viendo la última ubicación que compartiste, y tu historial hasta ese momento si el historial de ubicación está activado. Mientras el historial de ubicación está desactivado, tu historial se sigue guardando, y activarlo les muestra todo, incluido el tiempo en que estuvo desactivado; si tienes menos de 18 años, solo lo que venga después de activarlo. Aplicamos ambas cosas en nuestros servidores, no solo en la aplicación.

Compartir tu ubicación forma parte de estar en un círculo. Puedes pausarlo cuando quieras; para dejar de compartir definitivamente, sales del círculo. Si el círculo es tuyo, lo eliminas, o traspasas la propiedad y después sales.`,
  },
  ja: {
    version: '1.8-ja',
    body: `## スマートフォンから送られるもの

あなたの位置情報は、どこかへ送られる前にスマートフォン上で暗号化されます。暗号化されずに一緒に送られるのは、どの端末とどのサークルか、あなたを表す仮名、そしてその日付です。

## 読める人

このサークルの全員が、あなたの現在地を見られます。18歳未満の場合は、あなたが選んだ人だけです。あなたがいた場所は、位置履歴をオンにしたときだけ見られます。後から参加した人は、参加した日以降の履歴を見られます。ただし、その人を招待した人があなたの履歴も見せることを選んだ場合は除きます。

## 途中で扱う事業者

Cloudflareが通信を中継し、あなたのIPアドレスを知ることができます。Netcupがニュルンベルクでサーバーをホスティングしています。AppleとGoogleは通知を届け、どのサークルに関する通知かは分かりますが、内容は分かりません。Pingolin LLCは米国に拠点を置き、サーバーはドイツにあります。そのため、どちらの国の当局も、当社が暗号化せずに保持している情報を入手できる可能性があります。

## 保存期間

履歴：無料のサークルでは2日間、プレミアムでは1年間。その後削除されます。最後に共有した位置は、最長12か月保存されます。

## 共有をやめるには

いつでも共有を一時停止できます。リアルタイムの共有をオフにすると、Trackはサークルへの位置情報の送信をやめます。メンバーには、最後に共有した位置と、位置履歴がオンならそれまでの履歴が見えることがあります。位置履歴がオフの間も履歴は保存され、オンにすると、オフだった期間も含めてすべてが見えるようになります。18歳未満の場合は、オンにした後の分だけです。どちらもアプリだけでなく、サーバー側でも適用しています。

位置情報の共有は、サークルに参加していることの一部です。いつでも一時停止できます。共有を完全にやめるには、サークルを退出します。オーナーの場合は、サークルを削除するか、オーナー権限を譲渡してから退出します。`,
  },
  ko: {
    version: '1.8-ko',
    body: `## 휴대폰에서 나가는 것

내 위치는 어디로든 전송되기 전에 휴대폰에서 암호화됩니다. 암호화되지 않은 채 함께 전송되는 것은 어느 기기와 어느 서클인지, 나를 나타내는 가명, 그리고 날짜입니다.

## 볼 수 있는 사람

이 서클의 모든 사람이 지금 내가 있는 곳을 봅니다. 18세 미만이면 이 서클에서 내가 선택한 사람만 봅니다. 내가 있었던 곳은 위치 기록을 켰을 때만 볼 수 있고, 나중에 참여한 사람은 참여한 날부터 볼 수 있습니다. 다만 그 사람을 초대한 사람이 내 기록도 보여 주기로 선택한 경우는 예외입니다.

## 전송을 처리하는 곳

Cloudflare가 트래픽을 전달하며 내 IP 주소를 봅니다. Netcup이 뉘른베르크에서 서버를 호스팅합니다. Apple과 Google은 알림을 전달하며, 알림이 어느 서클에 관한 것인지는 알 수 있지만 내용은 결코 알 수 없습니다. Pingolin LLC는 미국에 있고 서버는 독일에 있으므로, 두 나라의 당국 모두 암호화되지 않은 채 보관된 정보를 얻을 수도 있습니다.

## 보관 기간

내 위치 기록: 무료 서클은 2일, 프리미엄 서클은 1년입니다. 그 후 삭제됩니다. 마지막으로 공유한 위치는 최대 12개월 보관됩니다.

## 공유 멈추기

원할 때 언제든 공유를 일시정지하세요. 실시간 위치 공유를 끄면 Track은 서클에 내 위치를 보내지 않습니다. 멤버들은 마지막으로 공유한 위치와, 위치 기록이 켜져 있다면 그때까지의 기록을 계속 볼 수도 있습니다. 위치 기록이 꺼져 있는 동안에도 기록은 보관되며, 켜면 꺼져 있던 기간을 포함해 모두 보이게 됩니다. 18세 미만이면 켠 이후의 기록만 보입니다. 두 가지 모두 앱뿐 아니라 서버에서도 적용됩니다.

위치 공유는 서클에 속해 있다는 것의 일부입니다. 언제든 일시정지할 수 있으며, 공유를 완전히 멈추려면 서클에서 나가면 됩니다. 소유자라면 서클을 삭제하거나, 소유권을 인계한 뒤 나가면 됩니다.`,
  },
  pt: {
    version: '1.8-pt',
    body: `## O que sai do seu celular

Sua localização é criptografada no seu celular antes de ir para qualquer lugar. Vão junto, sem criptografia: qual dispositivo e qual círculo, um pseudônimo seu e qual era o dia.

## Quem pode ver

Todos os membros deste círculo veem onde você está agora; se você tem menos de 18 anos, só os membros que você escolher. Eles veem onde você esteve só depois que você ativa o histórico de localização, e quem entrar depois vê isso a partir do dia em que entrar, a menos que a pessoa que o convidar escolha mostrar também o seu histórico.

## Quem lida com ela no caminho

A Cloudflare transporta o tráfego e vê seu endereço IP. A Netcup hospeda os servidores, em Nuremberg. A Apple e o Google entregam os alertas e podem ver a que círculo cada um se refere, nunca o que ele diz. A Pingolin LLC tem sede nos Estados Unidos e nossos servidores ficam na Alemanha, então as autoridades de qualquer um dos dois países podem vir a obter o que guardamos sem criptografia.

## Por quanto tempo guardamos

Seu histórico: dois dias em um círculo gratuito, um ano no Premium. Depois é excluído. A última localização que você compartilhou é guardada por até 12 meses.

## Parar

Pause o compartilhamento quando quiser. Desative o compartilhamento em tempo real e o Track para de enviar sua localização ao círculo: os membros ainda podem ver a última localização que você compartilhou, e seu histórico até então se o histórico de localização estiver ativado. Enquanto o histórico de localização estiver desativado, seu histórico continua sendo guardado, e ativá-lo mostra tudo a eles, inclusive o período em que esteve desativado; se você tem menos de 18 anos, só o que vem depois de você ativá-lo. Aplicamos as duas coisas nos nossos servidores, não só no app.

Compartilhar sua localização faz parte de estar em um círculo. Você pode pausar a qualquer momento; para parar de compartilhar de vez, você sai do círculo. Se o círculo for seu, você o exclui ou transfere a propriedade e depois sai.`,
  },
  zh: {
    version: '1.8-zh',
    body: `## 哪些信息会离开你的手机

你的位置在发出之前，就已在你的手机上加密。随之一起发送、未加密的有：哪台设备、哪个圈子、代表你的化名，以及日期。

## 谁能看到

此圈子里的每个人都能看到你现在的位置；如果你未满 18 岁，只有圈子里你选择的人能看到。只有在你开启位置历史后，他们才能看到你去过的地方；之后加入的人只能看到从其加入当天起的历史，除非邀请他们的人选择也向他们显示你的历史。

## 传输途中经手的服务

Cloudflare 传送网络流量，能看到你的 IP 地址。Netcup 在纽伦堡托管服务器。Apple 和 Google 递送通知，能看到通知与哪个圈子有关，但永远看不到通知内容。Pingolin LLC 位于美国，我们的服务器位于德国，因此两国的有关当局都可能获取我们未加密保存的信息。

## 我们保留多久

你的历史：免费圈子保留两天，高级版保留一年，之后删除。你最后共享的位置最多保留 12 个月。

## 停止共享

你可以随时暂停共享。关闭实时共享后，Track 就不再向圈子发送你的位置：成员仍可能看到你最后共享的位置；如果位置历史已开启，还可能看到你到那时为止的历史。位置历史关闭期间，你的历史仍会保留；开启后，他们会看到全部，包括关闭的那段时间；如果你未满 18 岁，只会看到开启之后的部分。这两项规则都在我们的服务器上执行，而不仅是在应用中。

共享你的位置是加入圈子的一部分。你可以随时暂停；若要永久停止共享，请离开圈子。作为所有者，你可以删除圈子，或者移交所有权后再离开。`,
  },
};

type Block = { kind: 'heading' | 'para'; text: string };

/**
 * The notice's small Markdown subset: `##` headings and paragraphs.
 *
 * Deliberately not a general renderer: that is all `location_notice_v1.md` uses.
 * Anything unrecognised falls through to a paragraph, so an unsupported
 * construct degrades to readable text rather than vanishing. The front matter
 * and the `#` title are dropped (the version is recorded, not read; the title is
 * the modal's own), and everything from `## The question` on is the button.
 */
export function parseNotice(markdown: string): Block[] {
  const out: Block[] = [];
  for (const raw of markdown.split('\n\n')) {
    const chunk = raw.trim();
    if (!chunk) continue;
    if (chunk.startsWith('version:') || chunk.startsWith('effective:')) continue;
    if (chunk.startsWith('## ')) {
      const title = chunk.slice(3).trim();
      if (title.toLowerCase() === 'the question') break;
      out.push({ kind: 'heading', text: title });
      continue;
    }
    if (chunk.startsWith('# ')) continue;
    out.push({ kind: 'para', text: chunk.split('\n').map((l) => l.trim()).join(' ') });
  }
  return out;
}

interface Props {
  circleName: string;
  /** What agreeing does: joining the circle, or creating it. */
  purpose: 'join' | 'create';
  /** (agreed, the notice version that was on screen). */
  onAnswer: (agreed: boolean, noticeVersion: string | null) => void;
}

export default function LocationConsentModal(props: Props) {
  const { t, locale } = useI18n();
  // In the page's language (`?lang=`), which the server answers in, or in English when it has none.
  const [notice] = createResource(locale, async (lang) => {
    const res = await apiGet<LocationNotice>(`/api/v1/consent/location/notice?lang=${encodeURIComponent(lang)}`);
    return res.success ? res.data : null;
  });
  const [answering, setAnswering] = createSignal(false);

  const fallback = () => FALLBACKS[locale()] ?? FALLBACKS.en;
  const body = () => parseNotice(notice()?.text || fallback().body);
  const answer = (agreed: boolean) => {
    if (answering()) return;
    setAnswering(true);
    // The version on screen: the fetched one, or the fallback's own ("1.8-fr"), so the server stamps that text.
    props.onAnswer(agreed, notice()?.version ?? fallback().version);
  };

  return (
    // No backdrop-click and no Escape handler: an opt-in statute wants an
    // unambiguous affirmative act, and a dialog that closes on a stray click
    // cannot tell "yes" from "go away". The two buttons are the only exits.
    <div class="consent-overlay">
      {/* No onEscape, for the same reason (the dialog still keeps focus in it). */}
      <Dialog labelledBy="consent-title" class="consent-dialog">
        <div class="consent-head">
          <p>{props.purpose === 'create' ? t('consent.beforeYouCreate') : t('consent.beforeYouJoin')}</p>
          <h2 id="consent-title">{props.circleName}</h2>
        </div>

        <div class="consent-body">
          <Show when={!notice.loading} fallback={<p class="consent-loading">{t('common.loading')}</p>}>
            <For each={body()}>
              {(b) => (b.kind === 'heading' ? <h3>{b.text}</h3> : <p>{b.text}</p>)}
            </For>
          </Show>
        </div>

        <div class="consent-foot">
          <button
            type="button"
            class="btn btn-secondary"
            disabled={answering()}
            onClick={() => answer(false)}
          >
            {t('consent.notNow')}
          </button>
          <button
            type="button"
            class="btn btn-primary"
            disabled={answering() || notice.loading}
            aria-describedby="consent-browser-note"
            onClick={() => answer(true)}
          >
            {props.purpose === 'create' ? t('consent.createCircle') : t('consent.joinCircle')}
          </button>
          {/* Under the buttons: the browser shares nothing, the phones do. */}
          <p id="consent-browser-note" class="consent-browser-note">{t('consent.browserNote')}</p>
        </div>
      </Dialog>
    </div>
  );
}
