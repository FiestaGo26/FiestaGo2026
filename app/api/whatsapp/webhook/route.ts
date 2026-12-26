import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase'
import {
  verifyWebhookSignature,
  extractInboundMessages,
  extractStatusEvents,
  messageText,
  categorizeInbound,
  normalizePhone,
  sendText,
  InvalidPhoneError,
  downloadWhatsappMedia,
  transcribeAudio,
  type WhatsappStatusEvent,
} from '@/lib/whatsapp'
import { handleCeoWhatsappCommand } from '@/lib/ceo-whatsapp'
import { sendEmail } from '@/lib/resend'
import { canRun, runAgent } from '@/lib/agents/runtime'
import { generateClientReply, isHumanHours, type ClientTurn } from '@/lib/client-assistant'
import { generateReply, countPlazasConSelloRestantes, mentionsQuoteGen, getButtonReply, type AgentTurn } from '@/lib/fiestago-agent'

// El webhook recibe datos externos (Meta) y llama a Claude → forzamos runtime
// Node.js y ejecución dinámica.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ─── GET: verificación del webhook (handshake de Meta) ───────────────────────
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const mode = searchParams.get('hub.mode')
  const token = searchParams.get('hub.verify_token')
  const challenge = searchParams.get('hub.challenge')

  if (mode === 'subscribe' && token && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return new NextResponse(challenge ?? '', { status: 200 })
  }
  return new NextResponse('Forbidden', { status: 403 })
}

// ─── POST: mensajes entrantes + eventos de estado ────────────────────────────
export async function POST(req: NextRequest) {
  // 1) Cuerpo CRUDO para verificar la firma (no usar req.json() antes de esto).
  const rawBody = await req.text()
  const signature = req.headers.get('x-hub-signature-256')

  if (!verifyWebhookSignature(rawBody, signature)) {
    return new NextResponse('Invalid signature', { status: 401 })
  }

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return new NextResponse('Bad payload', { status: 400 })
  }

  const supabase = createAdminClient()

  // 2. Procesar eventos de ESTADO (sent/delivered/read/failed).
  const statuses = extractStatusEvents(payload)
  for (const st of statuses) {
    try {
      await handleStatus(supabase, st)
    } catch (err) {
      console.error('[whatsapp webhook] error procesando status', st.id, err)
    }
  }

  // 3. Procesar mensajes ENTRANTES.
  const messages = extractInboundMessages(payload)
  for (const msg of messages) {
    try {
      await handleInbound(supabase, msg)
    } catch (err) {
      // No reventamos el webhook por un mensaje: log y seguimos. Devolver 200
      // evita que Meta reintente en bucle.
      console.error('[whatsapp webhook] error procesando mensaje', msg.id, err)
    }
  }

  return NextResponse.json({ ok: true })
}

// ─── Status outbound: actualiza la fila del mensaje saliente ────────────────
//
// Códigos típicos de error de Meta cuando el destinatario no es válido:
//   131000 — Generic user error
//   131026 — Receiver is incapable of receiving this message
//   131056 — Couldn't deliver message
// Marcar como whatsapp_invalid solo con códigos claros de número malo.
async function handleStatus(supabase: any, st: WhatsappStatusEvent) {
  const status = String(st.status || '').toLowerCase()
  const tsIso  = st.timestamp ? new Date(Number(st.timestamp) * 1000).toISOString() : new Date().toISOString()
  const update: Record<string, any> = {}

  if (status === 'sent')      update.status = 'sent'
  if (status === 'delivered') { update.delivered_at = tsIso; update.status = 'delivered' }
  if (status === 'read')      { update.read_at      = tsIso; update.status = 'read' }
  if (status === 'failed')    {
    update.failed_at    = tsIso
    update.status       = 'failed'
    const firstErr = st.errors?.[0]
    if (firstErr) {
      update.error_code   = firstErr.code ?? null
      update.error_detail = (firstErr.title || firstErr.message || JSON.stringify(firstErr)).slice(0, 500)
    }
  }

  if (Object.keys(update).length === 0) return

  const { data: outRow } = await supabase
    .from('whatsapp_messages')
    .select('id, provider_id, to_number')
    .eq('wa_message_id', st.id)
    .maybeSingle()

  if (!outRow) {
    console.warn('[whatsapp webhook] status para wa_id desconocido:', st.id, status)
    return
  }

  await supabase.from('whatsapp_messages').update(update).eq('id', outRow.id)

  // Si el fallo apunta a número inexistente, marcar al proveedor para no
  // reintentar y que la UI deje de mostrar el botón "Enviar".
  if (status === 'failed' && outRow.provider_id) {
    const code = update.error_code
    const isBadNumber = code === 131026 || code === 131056 || code === 131000
    if (isBadNumber) {
      await supabase.from('providers').update({
        whatsapp_invalid:        true,
        whatsapp_invalid_reason: `Meta error ${code}: ${update.error_detail || 'sin detalle'}`.slice(0, 500),
      }).eq('id', outRow.provider_id)
    }
  }
}

async function handleInbound(supabase: any, msg: any) {
  const fromNumber = normalizePhone(msg.from)
  const category   = categorizeInbound(msg)

  // 0) Si el mensaje es de AUDIO y tenemos Whisper, intentar transcribir
  //    ANTES de guardar — la transcripción va en `body` para que el agente
  //    razone con texto natural en lugar de "[audio]".
  let body = messageText(msg)
  let transcriptionUsed = false
  if (category === 'audio' && msg.audio?.id && process.env.OPENAI_API_KEY) {
    const media = await downloadWhatsappMedia(msg.audio.id)
    if (media) {
      const transcript = await transcribeAudio(media)
      if (transcript) {
        body = `🎙 ${transcript}`
        transcriptionUsed = true
      }
    }
  }

  // 0b) Respuestas del dueño al Agente CEO ("SI 1", "NO 2", "CEO"…).
  //     Solo desde ADMIN_WHATSAPP_NUMBER; el resto sigue el flujo normal.
  if (fromNumber && body && await handleCeoWhatsappCommand(supabase, fromNumber, body, msg.id)) return

  // 1) Localizar al proveedor por su número (heurística: últimos 9 dígitos).
  const provider = fromNumber ? await findProviderByPhone(supabase, fromNumber) : null

  // 2) Guardar el mensaje entrante. wa_message_id es UNIQUE → si ya existía
  //    (reintento de Meta), no lo reprocesamos para no responder dos veces.
  const { error: insertErr } = await supabase.from('whatsapp_messages').insert({
    wa_message_id: msg.id,
    direction: 'inbound',
    from_number: fromNumber,
    to_number: process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
    type: msg.type ?? 'text',
    body,
    payload: msg,
    status: transcriptionUsed ? 'received_transcribed' : 'received',
    provider_id: provider?.id ?? null,
  })

  if (insertErr) {
    if ((insertErr as any).code === '23505') return // duplicado: ya procesado
    throw insertErr
  }

  // 3) Número desconocido: casi siempre un cliente que escribe desde la web.
  //    No pasa por el agente de proveedores. En horario humano (L-V 10-20)
  //    recibe un acuse de recibo y Mariano un email; fuera de horario le
  //    contesta el asistente de clientes.
  if (!provider) {
    console.warn('[whatsapp webhook] mensaje de número no asociado a proveedor:', fromNumber)
    if (fromNumber) {
      if (isHumanHours()) await acknowledgeUnknownSender(supabase, fromNumber, body)
      else await answerClientOutOfHours(supabase, fromNumber, body)
    }
    return
  }

  // 3b) Si es 'contacts', guardamos los teléfonos en agent_notes para revisión.
  if (category === 'contact') {
    const phones = (msg.contacts || [])
      .flatMap((c: any) => (c.phones || []).map((p: any) => p.wa_id || p.phone))
      .filter(Boolean)
    if (phones.length > 0) {
      const note = `[Contacto recibido por WhatsApp ${new Date().toISOString().slice(0,16)}]: ${phones.join(', ')}`
      const { data: cur } = await supabase
        .from('providers').select('agent_notes').eq('id', provider.id).single()
      const merged = [(cur?.agent_notes || ''), note].filter(Boolean).join('\n').slice(0, 2000)
      await supabase.from('providers').update({ agent_notes: merged }).eq('id', provider.id)
    }
  }

  // 3c) Multimedia (visual / audio sin Whisper / other): responder con
  //     cortesía pidiendo texto y marcar para revisión del admin.
  const needsCourtesy =
    category === 'visual' ||
    (category === 'audio' && !transcriptionUsed) ||
    category === 'other'

  if (needsCourtesy && fromNumber) {
    const courtesy = category === 'audio'
      ? '¡Gracias por el mensaje! 🙏 ¿Me lo puedes poner por escrito y te cuento los detalles?'
      : category === 'visual'
        ? '¡Gracias por compartirlo! No puedo abrir adjuntos por aquí. ¿Me lo cuentas en un mensaje de texto y seguimos?'
        : '¡Gracias! ¿Me lo puedes poner por escrito y te cuento los detalles?'

    try {
      const waId = await sendText(fromNumber, courtesy)
      await supabase.from('whatsapp_messages').insert({
        wa_message_id: waId || null,
        direction:     'outbound',
        from_number:   process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
        to_number:     fromNumber,
        type:          'text',
        body:          courtesy,
        status:        'sent',
        provider_id:   provider.id,
      })
    } catch (err: any) {
      if (err instanceof InvalidPhoneError) {
        await markProviderInvalidWhatsapp(supabase, provider.id, `Número no E.164 válido: "${fromNumber}"`)
      } else {
        console.error('[whatsapp webhook] cortesía sendText falló:', err?.message)
      }
    }
    await supabase.from('providers').update({ tag: 'WhatsApp · revisar adjunto' }).eq('id', provider.id)
    return
  }

  // 4) Reconstruir el historial de la conversación con este proveedor.
  const { data: rows } = await supabase
    .from('whatsapp_messages')
    .select('direction, body, created_at')
    .eq('provider_id', provider.id)
    .order('created_at', { ascending: true })

  const history: AgentTurn[] = (rows ?? [])
    .filter((r: any) => r.body)
    .map((r: any) => ({
      role: r.direction === 'inbound' ? 'user' : 'assistant',
      text: r.body as string,
    }))

  // 4b) DEFENSAS contra bucles de autoresponder. Si el bot remoto manda
  //     mensajes rápido o el cerebro responde a su propio bucle, podemos
  //     emitir decenas de respuestas en minutos y quemar el quality
  //     rating de la cuenta de WhatsApp Business (Meta nos rate-limita o
  //     suspende). Tres frenos:
  //
  //     a) COOLDOWN 60s — si ya respondimos hace <60s al mismo provider,
  //        no respondemos otra vez. Cubre duplicados instantáneos del
  //        bot remoto y pings rápidos.
  //
  //     b) CAP 5 respuestas/hora — máximo 5 outbounds del cerebro por
  //        provider en 1 hora. Pasado el cap, marcamos al provider con
  //        un tag de revisión y dejamos de responder.
  //
  //     c) MAX 2 "mensaje automático" — si ya soltamos el aviso de bot
  //        2 veces en una hora, el de enfrente es bot seguro y no vamos
  //        a sacar nada insistiendo.
  const nowMs = Date.now()
  // Solo cuentan como "respuestas del cerebro" los outbounds de texto:
  // las plantillas del outreach/follow-up NO son respuestas del cerebro,
  // son tomas de contacto en frío. Si las contásemos, cada plantilla
  // enviada activaría un cooldown de 60s que anularía la respuesta del
  // cerebro al primer inbound del proveedor (autoresponder rápido o
  // clic en botón "Cuéntame más"/"Me apunto" en <60s). Ese bug hizo
  // que se perdieran conversaciones calientes.
  const outboundsRecientes = (rows ?? [])
    .filter((r: any) => r.direction === 'outbound' && r.body && r.type !== 'template')
    .map((r: any) => ({ body: r.body as string, ts: new Date(r.created_at).getTime() }))

  const ultimoOutboundMs = outboundsRecientes.length
    ? outboundsRecientes[outboundsRecientes.length - 1].ts
    : 0
  if (ultimoOutboundMs > 0 && nowMs - ultimoOutboundMs < 60_000) {
    console.log(`[whatsapp webhook] cooldown activo (último outbound hace ${Math.round((nowMs - ultimoOutboundMs) / 1000)}s) — provider ${provider.id} (${provider.name})`)
    return
  }

  const outboundsUltimaHora = outboundsRecientes.filter((o: { body: string; ts: number }) => nowMs - o.ts < 3_600_000)
  if (outboundsUltimaHora.length >= 5) {
    console.warn(`[whatsapp webhook] cap horario (${outboundsUltimaHora.length} respuestas última hora) — provider ${provider.id} (${provider.name}) marcado para revisión`)
    await supabase.from('providers')
      .update({ tag: 'WhatsApp · cap respuestas alcanzado, revisar' })
      .eq('id', provider.id)
    return
  }

  const vecesQueAvisamosBot = outboundsUltimaHora
    .filter((o: { body: string; ts: number }) => /mensaje autom[áa]tico/i.test(o.body))
    .length
  if (vecesQueAvisamosBot >= 2) {
    console.warn(`[whatsapp webhook] ya avisamos ${vecesQueAvisamosBot}x que es bot — provider ${provider.id} (${provider.name}) marcado para revisión`)
    await supabase.from('providers')
      .update({ tag: 'WhatsApp · autoresponder confirmado, revisar' })
      .eq('id', provider.id)
    return
  }

  // 5) SHORTCUT — si el inbound actual es uno de los 3 botones de la
  //    plantilla y es el PRIMER turno del proveedor (responde al
  //    cold-open), saltamos el cerebro y devolvemos un script
  //    determinista. Más rápido, gratis, sin riesgo de que el modelo
  //    fusione otros principios y omita el bloque IA.
  //    Solo aplica al primer turno: si ya hay historial conversacional,
  //    el cerebro entra normalmente.
  const previousInbounds = history.filter(h => h.role === 'user').length
  const isFirstInbound = previousInbounds === 1   // contando el actual
  const currentInboundText = history.filter(h => h.role === 'user').slice(-1)[0]?.text || ''
  const hardcodedReply = isFirstInbound
    ? getButtonReply(currentInboundText, {
        name:     provider.name,
        category: provider.category,
        city:     provider.city,
      })
    : null

  // 5b) Si no hubo shortcut, el cerebro IA genera la respuesta.
  //     Calculamos las plazas con sello (cupo de 100 - aprobados).
  const plazasConSello = await countPlazasConSelloRestantes()

  // A/B: asignamos bucket si no lo tiene (50/50). El bucket controla si el
  // cerebro puede usar el principio #10 (gancho Quote Generator IA).
  let bucket = provider.quote_gen_bucket as 'treatment' | 'control' | null
  if (!bucket) {
    bucket = Math.random() < 0.5 ? 'treatment' : 'control'
    await supabase.from('providers').update({ quote_gen_bucket: bucket }).eq('id', provider.id)
  }

  // Torre de control: solo responde si el agente «Atender» está activado,
  // sin pausar y dentro de su tope (lib/agents/runtime.ts). Si no, el
  // mensaje queda guardado y sin respuesta automática.
  const gate = await canRun('atender')
  if (!gate.ok) {
    console.warn(`[whatsapp webhook] Atender no responde a ${provider.id}: ${gate.reason}`)
    return
  }

  let reply: string
  if (hardcodedReply) {
    reply = hardcodedReply
  } else {
    try {
      const run = await runAgent('atender', `Responder por WhatsApp a ${provider.name}`, () => generateReply({
        provider: {
          name: provider.name,
          category: provider.category,
          city: provider.city,
          social_handle: provider.social_handle,
        },
        plazasConSello,
        quoteGenAllowed: bucket === 'treatment',
        history,
      }))
      if (!run.ran) {
        console.warn(`[whatsapp webhook] Atender no responde a ${provider.id}: ${run.reason}`)
        return
      }
      reply = run.result
    } catch (err: any) {
      console.error('[whatsapp webhook] Claude generateReply falló:', err?.message)
      await supabase.from('whatsapp_messages').insert({
        wa_message_id: null,
        direction: 'outbound',
        from_number: process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
        to_number: fromNumber,
        type: 'text',
        body: `[ERROR Claude] ${String(err?.message || err).slice(0, 500)}`,
        status: 'failed_claude',
        provider_id: provider.id,
      })
      return
    }
  }

  // Blindaje contra respuestas degradadas del cerebro: vacío, demasiado
  // corto, o solo emojis/símbolos sin letras. Vimos al cerebro colapsar
  // y responder "👍" en bucles con autoresponders — eso no se envía nunca.
  const replyClean = (reply || '').trim()
  const tieneLetras = /[a-zñáéíóúü]/i.test(replyClean)
  if (!replyClean || replyClean.length < 15 || !tieneLetras) {
    console.warn(`[whatsapp webhook] respuesta degradada del cerebro (len=${replyClean.length}): "${replyClean.slice(0, 80)}" — provider ${provider.id}`)
    await supabase.from('whatsapp_messages').insert({
      direction: 'outbound', from_number: process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
      to_number: fromNumber, type: 'text',
      body: `[ERROR Claude] respuesta degradada (${replyClean.length} chars): "${replyClean.slice(0, 200)}"`,
      status: 'failed_degraded', provider_id: provider.id,
    })
    return
  }

  // 6) Enviar por WhatsApp (dentro de la ventana de 24h, texto libre permitido).
  let waId: string
  try {
    waId = await sendText(fromNumber!, reply)
  } catch (err: any) {
    if (err instanceof InvalidPhoneError) {
      await markProviderInvalidWhatsapp(supabase, provider.id, `Número no E.164 válido: "${fromNumber}"`)
      await supabase.from('whatsapp_messages').insert({
        direction: 'outbound', from_number: process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
        to_number: fromNumber, type: 'text',
        body: `[ERROR número inválido] no se envía respuesta — proveedor marcado whatsapp_invalid`,
        status: 'failed_invalid_phone', provider_id: provider.id,
      })
      return
    }
    console.error('[whatsapp webhook] sendText falló:', err?.message)
    await supabase.from('whatsapp_messages').insert({
      wa_message_id: null,
      direction: 'outbound',
      from_number: process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
      to_number: fromNumber,
      type: 'text',
      body: `[ERROR sendText] ${String(err?.message || err).slice(0, 500)}\n\n--- Claude generó ---\n${reply.slice(0, 800)}`,
      status: 'failed_send',
      provider_id: provider.id,
    })
    return
  }

  // 7) Guardar el saliente.
  await supabase.from('whatsapp_messages').insert({
    wa_message_id: waId || null,
    direction: 'outbound',
    from_number: process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
    to_number: fromNumber,
    type: 'text',
    body: reply,
    status: 'sent',
    provider_id: provider.id,
    mentions_quote_gen: mentionsQuoteGen(reply),
  })
}

// Busca un proveedor cuyo phone u outreach_whatsapp contenga los últimos 9
// dígitos del número entrante. Estrategia escalonada (en orden de fiabilidad):
//   0. NUEVO: ¿Hay un outbound reciente nuestro hacia este mismo número?
//      Si sí, el provider_id de ese outbound es la fuente MÁS fiable (es a
//      quien le abrimos la ventana de 24h). Esto evita confusiones cuando
//      hay 2+ providers en BD con el mismo phone (duplicados antiguos vs
//      ficha nueva — pasó con Mariano TEST y Estudio Lumen).
//   1. ilike directo en providers, ordenado por created_at DESC (el nuevo
//      gana sobre el antiguo en caso de empate de número).
//   2. Fallback adicional: outbound antiguo si los anteriores fallan.
async function findProviderByPhone(supabase: any, normalized: string) {
  const last9 = normalized.slice(-9)

  // 0. Provider del último outbound a este número (PRIORIDAD)
  //    Cubre el caso típico: acabamos de mandar la plantilla a Estudio
  //    Lumen y el usuario responde — el outbound más reciente nos dice
  //    que es ESE provider, no otro con el mismo phone.
  {
    const { data: out } = await supabase
      .from('whatsapp_messages')
      .select('provider_id, created_at')
      .eq('direction', 'outbound')
      .eq('to_number', normalized)
      .not('provider_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (out?.provider_id) {
      const { data: prov } = await supabase
        .from('providers')
        .select('id, name, category, city, social_handle, phone, outreach_whatsapp, quote_gen_bucket')
        .eq('id', out.provider_id)
        .maybeSingle()
      if (prov) return prov
    }
  }

  // 1. ilike directo, ordenado por created_at DESC (provider más reciente
  //    primero, para que el "nuevo" gane si hay duplicados antiguos).
  {
    const { data } = await supabase
      .from('providers')
      .select('id, name, category, city, social_handle, phone, outreach_whatsapp, quote_gen_bucket')
      .or(`phone.ilike.%${last9}%,outreach_whatsapp.ilike.%${last9}%`)
      .order('created_at', { ascending: false })
      .limit(1)
    if (data?.[0]) return data[0]
  }

  // 2. Fallback: buscar el outbound más reciente con to_number = from_number.
  //    El outbound siempre lleva to_number normalizado (sin espacios, sin +)
  //    porque pasa por normalizePhone antes de mandarse.
  {
    const { data: out } = await supabase
      .from('whatsapp_messages')
      .select('provider_id')
      .eq('direction', 'outbound')
      .eq('to_number', normalized)
      .not('provider_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (out?.provider_id) {
      const { data: prov } = await supabase
        .from('providers')
        .select('id, name, category, city, social_handle, phone, outreach_whatsapp, quote_gen_bucket')
        .eq('id', out.provider_id)
        .single()
      if (prov) return prov
    }
  }

  return null
}

// Conversación con un número que no es proveedor (salientes sin provider_id)
async function clientHistory(supabase: any, number: string): Promise<{ turns: ClientTurn[]; outbound: number[] }> {
  const { data } = await supabase.from('whatsapp_messages')
    .select('direction, body, type, created_at')
    .is('provider_id', null)
    .or(`from_number.eq.${number},to_number.eq.${number}`)
    .order('created_at', { ascending: false }).limit(30)
  const rows = (data || []).reverse()
  return {
    turns: rows.filter((r: any) => r.body && !String(r.body).startsWith('[ERROR'))
      .map((r: any) => ({ role: r.direction === 'inbound' ? 'user' : 'assistant', text: r.body })),
    outbound: rows.filter((r: any) => r.direction === 'outbound').map((r: any) => new Date(r.created_at).getTime()),
  }
}

async function answerClientOutOfHours(supabase: any, fromNumber: string, body: string) {
  const { turns, outbound } = await clientHistory(supabase, fromNumber)
  const now = Date.now()
  // Frenos anti-bucle, como con proveedores: 60 s entre respuestas y 8 por hora
  if (outbound.length && now - outbound[outbound.length - 1] < 60_000) return
  if (outbound.filter(t => now - t < 3_600_000).length >= 8) return

  let reply = ''
  try {
    // Torre de control: sin «Atender» activado (o en pausa / tope) no hay
    // respuesta de IA; queda el acuse de recibo de siempre.
    const run = await runAgent('atender', 'Responder WhatsApp de cliente fuera de horario', () => generateClientReply(turns))
    if (run.ran) reply = run.result
  } catch (err: any) {
    console.error('[whatsapp webhook] asistente de clientes falló:', err?.message)
  }
  if (!reply || reply.length < 15) {
    // Sin respuesta útil del modelo: al menos el acuse de recibo
    await acknowledgeUnknownSender(supabase, fromNumber, body)
    return
  }
  try {
    const waId = await sendText(fromNumber, reply)
    await supabase.from('whatsapp_messages').insert({
      wa_message_id: waId || null, direction: 'outbound',
      from_number: process.env.WHATSAPP_PHONE_NUMBER_ID ?? null, to_number: fromNumber,
      type: 'text', body: reply, status: 'sent',
    })
  } catch (err: any) {
    console.error('[whatsapp webhook] respuesta del asistente de clientes no enviada:', err?.message)
  }

  // Aviso a Mariano, uno por conversación y día, para que lo retome en horario
  const { count } = await supabase.from('whatsapp_messages')
    .select('id', { count: 'exact', head: true })
    .is('provider_id', null).eq('direction', 'inbound').eq('from_number', fromNumber)
    .gte('created_at', new Date(now - 86400_000).toISOString())
  if ((count || 0) <= 1) {
    await sendEmail({
      to:      process.env.ADMIN_EMAIL || 'contacto@fiestago.es',
      subject: `💬 WhatsApp de cliente fuera de horario: +${fromNumber} · FiestaGo`,
      text:    `Un cliente ha escrito fuera de horario y le ha contestado el asistente:\n\n+${fromNumber}\n"${(body || '').slice(0, 1000)}"\n\nRespuesta del asistente:\n"${reply.slice(0, 1000)}"\n\nRetómalo en horario desde el panel: https://fiestago.es/admin`,
    }).catch(() => {})
  }
}

const CLIENT_ACK = '¡Hola! Gracias por escribir a FiestaGo 👋 Te responde una persona del equipo lo antes posible (atendemos de lunes a viernes de 10:00 a 20:00 y los sábados de 10:00 a 14:00). Mientras, si nos cuentas qué celebras, la fecha y la ciudad, te ayudamos a encontrar proveedor. (Si eres profesional y quieres darte de alta, dínoslo también.)'

async function acknowledgeUnknownSender(supabase: any, fromNumber: string, body: string) {
  const { count } = await supabase.from('whatsapp_messages')
    .select('id', { count: 'exact', head: true })
    .eq('direction', 'outbound').eq('to_number', fromNumber)
    .gte('created_at', new Date(Date.now() - 86400_000).toISOString())
  if (count) return

  try {
    const waId = await sendText(fromNumber, CLIENT_ACK)
    await supabase.from('whatsapp_messages').insert({
      wa_message_id: waId || null,
      direction:     'outbound',
      from_number:   process.env.WHATSAPP_PHONE_NUMBER_ID ?? null,
      to_number:     fromNumber,
      type:          'text',
      body:          CLIENT_ACK,
      status:        'sent',
    })
  } catch (err: any) {
    console.error('[whatsapp webhook] acuse a número desconocido falló:', err?.message)
  }

  await sendEmail({
    to:      process.env.ADMIN_EMAIL || 'contacto@fiestago.es',
    subject: `💬 WhatsApp nuevo de +${fromNumber} · FiestaGo`,
    text:    `Te ha escrito un número que no es proveedor (probablemente un cliente):\n\n+${fromNumber}\n"${(body || '').slice(0, 1000)}"\n\nSe le ha enviado un acuse de recibo automático. Contesta desde el panel: https://fiestago.es/admin`,
  }).catch(() => {})
}

// Marca un proveedor como WhatsApp inválido para no reintentar.
async function markProviderInvalidWhatsapp(supabase: any, providerId: string, reason: string) {
  try {
    await supabase
      .from('providers')
      .update({
        whatsapp_invalid:        true,
        whatsapp_invalid_reason: reason.slice(0, 500),
      })
      .eq('id', providerId)
  } catch (err) {
    console.error('[whatsapp webhook] markProviderInvalidWhatsapp falló:', (err as any)?.message)
  }
}
