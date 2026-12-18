-- Copia cifrada de la sesión de WhatsApp. Solo accede la clave secreta: RLS activo y sin políticas públicas.
create table if not exists public.whatsapp_session (
    name text primary key,
    data text not null,
    updated_at timestamptz not null default now()
);
alter table public.whatsapp_session enable row level security;
revoke all on public.whatsapp_session from anon, authenticated;
grant select, insert, update, delete on public.whatsapp_session to service_role;
