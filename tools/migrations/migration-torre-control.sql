-- ═════════════════════════════════════════════════════════════════
-- FiestaGo · Torre de control (Fase 1)
-- Edificio de agentes de IA: cada agente es una fila de `agents`, con su
-- planta, si está construido, qué le falta y si está activado. Todos los
-- agentes pasan por lib/agents/runtime.ts, que comprueba enabled/paused,
-- el tope diario y el tope de coste mensual antes de ejecutar nada.
--
-- Seguridad: RLS activo en todas las tablas y SIN políticas: solo el
-- service_role (APIs del admin con x-admin-password) lee y escribe.
-- Tiempo real: cada cambio manda por Supabase Realtime (broadcast público,
-- tema "torre") solo el NOMBRE de la tabla que ha cambiado, nunca datos;
-- la pantalla /admin/torre vuelve a pedir los datos a la API del admin.
--
-- Nota: la tabla de incidencias se llama `agent_incidents` (no
-- `incidents`) porque `incidents` ya es el nombre de las incidencias de
-- reservas (tools/migrations/migration-incidents.sql). Igual con la de
-- ajustes: `torre_settings`.
-- ═════════════════════════════════════════════════════════════════

create table if not exists agents (
  id             text primary key,
  floor          int  not null check (floor between 0 and 3),
  position       int  not null default 0,
  name           text not null,
  description    text,
  source         text,                          -- dónde vive el código / qué lo dispara
  enabled        boolean not null default false,
  paused         boolean not null default false,
  build_status   text not null default 'pendiente'
                   check (build_status in ('pendiente', 'construido', 'funcionando')),
  missing        text[] not null default '{}',  -- lo que le falta para funcionar
  done           text[] not null default '{}',  -- checklist: hecho
  tested         text[] not null default '{}',  -- checklist: probado
  status         text not null default 'idle'
                   check (status in ('working', 'idle', 'error', 'paused')),
  current_task   text,
  last_heartbeat timestamptz,
  daily_cap      int,                           -- null = sin tope diario
  today_count    int  not null default 0,
  today_date     date,                          -- día (Madrid) al que se refiere today_count
  updated_at     timestamptz not null default now()
);

create table if not exists agent_events (
  id        bigint generated always as identity primary key,
  agent_id  text references agents(id) on delete cascade,
  at        timestamptz not null default now(),
  level     text not null default 'info' check (level in ('info', 'warn', 'error')),
  text      text not null
);
create index if not exists agent_events_at_idx on agent_events(at desc);
create index if not exists agent_events_agent_idx on agent_events(agent_id, at desc);

create table if not exists jobs (
  id          uuid primary key default gen_random_uuid(),
  agent_id    text not null references agents(id) on delete cascade,
  status      text not null default 'running'
                check (status in ('queued', 'running', 'done', 'failed', 'skipped')),
  payload     jsonb,
  result      jsonb,
  error       text,
  created_at  timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists jobs_agent_idx on jobs(agent_id, created_at desc);

create table if not exists agent_costs (
  id         bigint generated always as identity primary key,
  agent_id   text references agents(id) on delete set null,
  at         timestamptz not null default now(),
  concept    text not null,
  amount_eur numeric(10, 4) not null check (amount_eur >= 0)
);
create index if not exists agent_costs_at_idx on agent_costs(at desc);

create table if not exists decisions (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  proposed_by text references agents(id) on delete set null,
  title       text not null,
  detail      text,
  cost_eur    numeric(10, 2),
  payload     jsonb,                            -- qué se ejecuta si se aprueba (Fase 2)
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_at  timestamptz
);
create index if not exists decisions_status_idx on decisions(status, created_at desc);

create table if not exists agent_incidents (
  id           uuid primary key default gen_random_uuid(),
  agent_id     text references agents(id) on delete set null,
  at           timestamptz not null default now(),
  diagnosis    text not null,
  action_taken text,
  status       text not null default 'open' check (status in ('open', 'fixed', 'ignored'))
);
create index if not exists agent_incidents_at_idx on agent_incidents(at desc);

create table if not exists torre_settings (
  id                   int primary key default 1 check (id = 1),
  paused_all           boolean not null default false,
  paused_reason        text,
  monthly_cost_cap_eur numeric(10, 2) not null default 50,
  updated_at           timestamptz not null default now()
);
insert into torre_settings (id) values (1) on conflict (id) do nothing;

-- ── RLS: solo service_role ────────────────────────────────────────
alter table agents          enable row level security;
alter table agent_events    enable row level security;
alter table jobs            enable row level security;
alter table agent_costs     enable row level security;
alter table decisions       enable row level security;
alter table agent_incidents enable row level security;
alter table torre_settings  enable row level security;
revoke all on agents, agent_events, jobs, agent_costs, decisions, agent_incidents, torre_settings from anon, authenticated;

-- ── Arranque atómico de una ejecución ─────────────────────────────
-- Comprueba, en este orden: agente existe, enabled, no pausado, la torre
-- no está pausada, el gasto del mes no supera el tope (si lo supera pausa
-- toda la torre) y el tope diario. Si todo va bien suma `p_units` al
-- contador de hoy, marca working y escribe el latido.
create or replace function torre_try_start(p_agent text, p_task text, p_units int default 1)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  a      agents%rowtype;
  s      torre_settings%rowtype;
  today  date := (now() at time zone 'Europe/Madrid')::date;
  month_start timestamptz := date_trunc('month', now() at time zone 'Europe/Madrid') at time zone 'Europe/Madrid';
  spent  numeric;
  used   int;
begin
  select * into a from agents where id = p_agent for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'agente desconocido'); end if;
  if not a.enabled then return jsonb_build_object('ok', false, 'reason', 'no activado'); end if;
  if a.paused then return jsonb_build_object('ok', false, 'reason', 'pausado'); end if;

  select * into s from torre_settings where id = 1;
  if s.paused_all then return jsonb_build_object('ok', false, 'reason', coalesce('torre pausada: ' || s.paused_reason, 'torre pausada')); end if;

  select coalesce(sum(amount_eur), 0) into spent from agent_costs where at >= month_start;
  if spent >= s.monthly_cost_cap_eur then
    update torre_settings set paused_all = true, updated_at = now(),
      paused_reason = format('tope de coste mensual alcanzado (%s € de %s €)', round(spent, 2), s.monthly_cost_cap_eur)
      where id = 1;
    insert into agent_events(agent_id, level, text)
      values (p_agent, 'error', format('Torre pausada: gasto del mes %s € ≥ tope %s €', round(spent, 2), s.monthly_cost_cap_eur));
    return jsonb_build_object('ok', false, 'reason', 'tope de coste mensual');
  end if;

  used := case when a.today_date = today then a.today_count else 0 end;
  if a.daily_cap is not null and used + p_units > a.daily_cap then
    return jsonb_build_object('ok', false, 'reason', format('tope diario (%s/%s)', used, a.daily_cap));
  end if;

  update agents set today_count = used + p_units, today_date = today, status = 'working',
    current_task = p_task, last_heartbeat = now(), updated_at = now()
    where id = p_agent;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function torre_try_start(text, text, int) from public, anon, authenticated;
grant execute on function torre_try_start(text, text, int) to service_role;

-- ── Aviso en tiempo real (solo el nombre de la tabla) ─────────────
create or replace function torre_notify()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform realtime.send(jsonb_build_object('table', tg_table_name), 'change', 'torre', false);
  return null;
exception when others then
  return null;   -- el aviso nunca puede romper una escritura
end;
$$;
revoke all on function torre_notify() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['agents', 'agent_events', 'jobs', 'agent_costs', 'decisions', 'agent_incidents', 'torre_settings'] loop
    execute format('drop trigger if exists %I_torre_notify on %I', t, t);
    execute format('create trigger %I_torre_notify after insert or update or delete on %I for each statement execute function torre_notify()', t, t);
  end loop;
end $$;

-- ── Siembra de los 15 agentes (estado revisado el 23-12-2026) ─────
-- Solo upsert de la ficha; no pisa enabled/paused/contadores si ya existen.
insert into agents (id, floor, position, name, description, source, build_status, enabled, daily_cap, missing, done, tested) values
-- Planta 0 · Dirección
('cerebro', 0, 1, 'Cerebro de crecimiento',
 'Agente CEO: parte diario e informe de los lunes, propone acciones y ejecuta la cola aprobada.',
 'lib/ceo-agent.ts · netlify/functions/ceo-tick-background.mts (pg_cron cada 10 min) · workflow ceo-agent.yml',
 'funcionando', true, 60, '{}',
 array['Parte diario y semanal con Claude', 'Propuestas con aprobación (panel y WhatsApp)', 'Cola de acciones aprobadas', 'Conectado a la torre'],
 array['Informes diarios generados hasta el 23-12-2026']),
('mantenimiento', 0, 2, 'Mantenimiento',
 'Vigila crons y funciones, diagnostica fallos y abre incidencias.',
 'Sin código (solo lib/balance-watch.ts avisa de saldo)',
 'pendiente', false, null,
 array['No existe el agente: falta el código que revise errores de jobs y crons y abra incidencias',
       'Lectura de logs de Netlify: falta NETLIFY_AUTH_TOKEN (solo lectura) en Netlify',
       'Lectura de ejecuciones de GitHub Actions: falta token de GitHub de solo lectura'],
 array['Aviso de saldo de Anthropic (balance-watch)'], '{}'),
-- Planta 1 · Proveedores
('rastrear', 1, 1, 'Rastrear',
 'Busca proveedores reales (OSM/HERE/DDG/Apify) por ciudad y categoría.',
 'lib/provider-search.ts · /api/admin/agent/free-run y auto-run (workflows agent-free-daily.yml, agent-daily.yml) · acción find_providers del CEO',
 'construido', false, 6,
 array['Las búsquedas guardan y mandan el email de captación sin una tanda aprobada por botón (debe pasar por Decisiones)',
       'Web oculta desde el 10-12-2026: la ruta se salta sola hasta «Abrir la web»'],
 array['Búsqueda gratuita y con Apify', 'Descarte de duplicados y sin WhatsApp', 'Conectado a la torre'],
 array['Última captación guardada el 10-12-2026']),
('filtrar', 1, 2, 'Filtrar',
 'Descarta leads basura y puntúa el encaje del proveedor.',
 'lib/lead-quality.ts (va dentro de Rastrear)',
 'construido', false, null,
 array['Hoy corre dentro de Rastrear: falta sacarlo como paso propio que reciba los leads y los pase a Redactar'],
 array['Filtro de nombres basura (junkLeadReason)', 'Puntuación con Claude'], '{}'),
('redactar', 1, 3, 'Redactar',
 'Prepara el email, WhatsApp, DM o formulario de cada proveedor.',
 'lib/outreach.ts (borradores) · /api/admin/send-outreach',
 'construido', false, null,
 array['Falta agrupar los borradores en tandas y proponer cada tanda en Decisiones (Aprobar/Rechazar) antes de enviar'],
 array['Plantillas de email, WhatsApp, DM y formulario web'], '{}'),
('llamar', 1, 4, 'Llamar',
 'Llama a proveedores presentándose siempre como asistente de IA.',
 'Sin código',
 'pendiente', false, null,
 array['Falta API key de Retell (RETELL_API_KEY)',
       'Número de voz para España (+34) dado de alta en Retell',
       'Guion que se presenta como asistente de IA de FiestaGo y ofrece hablar con una persona',
       'Horario permitido de llamadas y lista de exclusión',
       'Código del agente y aprobación por tanda en Decisiones'],
 '{}', '{}'),
('seguir', 1, 5, 'Seguir',
 'Seguimientos a proveedores contactados que no han contestado.',
 '/api/admin/agent/followup (workflow followup-daily.yml) · /api/admin/whatsapp/followup',
 'construido', false, 40,
 array['Los seguimientos salen sin tanda aprobada por botón (debe pasar por Decisiones)',
       'Freno de WhatsApp activo desde el 08-11-2026 (21,7 % de fallos de envío): reactivar el número en Meta y desbloquear el freno',
       'Web oculta desde el 10-12-2026: la ruta se salta sola'],
 array['Seguimientos por email y WhatsApp con plantilla', 'Conectado a la torre'], '{}'),
-- Planta 2 · Clientes
('contenido', 2, 1, 'Contenido',
 'Vídeo diario (HeyGen), posts e imágenes/vídeos con Flux y Kling, y publicación en redes.',
 '/api/cron/content-daily-generate y -poll · lib/social-publisher.ts · tools/fiegago-marketing-agent (Kling, en el PC)',
 'construido', false, 10,
 array['Recargar la API de HeyGen (sin segundos de vídeo según docs/PENDIENTES.md)',
       'UPLOADPOST_USER_PRO sin configurar en Netlify (cuentas de proveedores)',
       'Publicación en redes desactivada (social_autopublish = false) y web oculta'],
 array['Guion con Claude + vídeo HeyGen', 'Cola de publicación con tope diario', 'Conectado a la torre'],
 array['Último vídeo diario el 10-12-2026']),
('atender', 2, 2, 'Atender',
 'Contesta por WhatsApp a clientes fuera de horario y a proveedores que responden a la captación.',
 'app/api/whatsapp/webhook/route.ts · lib/client-assistant.ts · lib/conversation-ai.ts',
 'funcionando', true, 300, '{}',
 array['Respuesta IA a clientes fuera de horario', 'Respuesta IA a proveedores', 'Frenos anti-bucle', 'Conectado a la torre'],
 array['Mensajes entrantes y respuesta leída el 22-12-2026']),
('proponer', 2, 3, 'Proponer',
 'Prepara propuestas y presupuestos para el evento del cliente.',
 'lib/proposals.ts · lib/quote-generator.ts · lib/planner-ai.ts',
 'construido', false, null,
 array['Web oculta: los clientes no pueden pedir propuestas hasta «Abrir la web»',
       'Falta conectarlo a la torre (runtime) sin tocar el flujo de reservas'],
 array['Propuestas de evento y presupuestos'], array['Sin propuestas reales todavía (0 en event_proposals)']),
('reactivar', 2, 4, 'Reactivar',
 'Recupera clientes que dejaron una petición o propuesta a medias.',
 'Sin código',
 'pendiente', false, null,
 array['No existe el código del agente',
       'Plantilla de WhatsApp de reactivación sin aprobar en Meta',
       'Consentimiento de comunicaciones comerciales de cada cliente (campo y casilla en los formularios)'],
 '{}', '{}'),
-- Planta 3 · Reservas
('cobro', 3, 1, 'Cobro',
 'Cobra señal y resto con Stripe Connect en la cuenta del proveedor y recuerda el segundo pago.',
 'lib/stripe-connect.ts · lib/booking-payments.ts · /api/cron/second-payment-reminders (sin programar)',
 'construido', false, null,
 array['Cuenta de Stripe de FiestaGo verificada y Connect activado (Express, España)',
       'STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET y STRIPE_CONNECT_WEBHOOK_SECRET en Netlify',
       'Las reservas antiguas aún usan pago simulado (/api/mock/pay-first)',
       'FIESTAGO_TEST_MODE=true en Netlify: quitarlo antes de cobrar de verdad',
       'El cron second-payment-reminders no tiene programador'],
 array['Cargo directo con Stripe Connect en acuerdos', 'Cancelación por el cliente'], '{}'),
('factura', 3, 2, 'Factura',
 'Emite facturas (Verifactu) con cada pago.',
 'lib/invoicing/*',
 'construido', false, null,
 array['Las facturas no se emiten solas al cobrar: falta conectarlas a los pagos de Stripe',
       'Alta en Hacienda (036) de FiestaGo',
       'Aviso al proveedor a los 75 días sin cobrar'],
 array['Generador de facturas y PDF', 'Verifactu'], array['Última factura el 25-08-2026']),
('evidencia', 3, 3, 'Evidencia',
 'Reúne pruebas (acuerdo aceptado, mensajes, entrega) cuando un cliente abre una disputa.',
 'Tabla dispute_events (sin código)',
 'pendiente', false, null,
 array['No hay código que prepare el expediente de la disputa',
       'Webhook charge.dispute.* de Stripe sin configurar',
       'Botón de aprobación: las pruebas nunca se envían solas a Stripe'],
 '{}', '{}'),
('whatsapp', 3, 4, 'WhatsApp',
 'Avisos de reserva por WhatsApp (confirmación, recordatorios, día del evento).',
 'Sin código (los recordatorios de reserva hoy van por email)',
 'pendiente', false, null,
 array['No hay código de avisos de reserva por WhatsApp',
       'Plantillas de recordatorio de reserva sin aprobar en Meta',
       'Freno de WhatsApp activo desde el 08-11-2026'],
 '{}', '{}')
on conflict (id) do update set
  floor = excluded.floor, position = excluded.position, name = excluded.name,
  description = excluded.description, source = excluded.source;
