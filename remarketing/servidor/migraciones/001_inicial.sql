create extension if not exists pg_trgm;

-- Datos de Limenka. Sin llaves foráneas: una cotización, un seguimiento o un
-- pedido puede llegar sin su contacto, porque el endpoint filtra cada sección
-- por su propia fecha y solo entrega las esferas que el token puede ver.
--
-- visto_en: marca de la última descarga que trajo la fila.
-- ausente:  la fila estaba y una descarga completa de su periodo ya no la trajo.

create table contactos (
  id                text primary key,
  nombre            text,
  telefono          text,
  telefono_alterno  text,
  telefono_digitos  text generated always as (regexp_replace(coalesce(telefono, ''), '\D', '', 'g')) stored,
  es_cliente        boolean not null default false,
  es_oportunidad    boolean not null default false,
  fase_id           text,
  fase              text,
  categoria_id      text,
  categoria         text,
  perfil            text,
  linea             text,
  creado_en         timestamptz,
  ejecutivo_id      text,
  ejecutivo         text,
  esfera_id         text,
  esfera            text,
  visto_en          timestamptz not null,
  ausente           boolean not null default false
);
create index on contactos (creado_en desc nulls last, id);
create index on contactos (esfera, creado_en desc nulls last);
create index on contactos using gin (nombre gin_trgm_ops);
create index on contactos using gin (telefono_digitos gin_trgm_ops);

create table cotizaciones (
  id            text primary key,
  contacto_id   text,
  folio         text,
  fase_id       text,
  fase          text,
  categorias    text[] not null default '{}',
  skus          text[] not null default '{}',
  productos     jsonb not null default '[]',
  fecha         timestamptz,
  cerrada       boolean not null default false,
  descartada    boolean not null default false,
  estado        text,
  ejecutivo_id  text,
  ejecutivo     text,
  esfera_id     text,
  esfera        text,
  visto_en      timestamptz not null,
  ausente       boolean not null default false
);
create index on cotizaciones (fecha desc nulls last, id);
create index on cotizaciones (contacto_id);
create index on cotizaciones (esfera, fecha desc nulls last);
create index on cotizaciones using gin (categorias);
create index on cotizaciones using gin (folio gin_trgm_ops);

create table seguimientos (
  id             text primary key,
  contacto_id    text,
  cotizacion_id  text,
  fecha          timestamptz,
  canal          text,
  estatus        integer,
  motivo         text,
  observaciones  text,
  ejecutivo_id   text,
  ejecutivo      text,
  esfera_id      text,
  esfera         text,
  visto_en       timestamptz not null,
  ausente        boolean not null default false
);
create index on seguimientos (fecha desc nulls last, id);
create index on seguimientos (contacto_id, fecha desc nulls last);
create index on seguimientos (esfera, fecha desc nulls last);

create table pedidos (
  id              text primary key,
  folio           text,
  contacto_id     text,
  cotizacion_id   text,
  estatus         text,
  estatus_salida  text,
  cancelado       boolean not null default false,
  es_demo         boolean not null default false,
  categorias      text[] not null default '{}',
  skus            text[] not null default '{}',
  creado_en       timestamptz,
  aprobado_en     timestamptz,
  ejecutivo_id    text,
  ejecutivo       text,
  esfera_id       text,
  esfera          text,
  visto_en        timestamptz not null,
  ausente         boolean not null default false
);
create index on pedidos (creado_en desc nulls last, id);
create index on pedidos (contacto_id);

create table ejecutivos (
  id         text primary key,
  nombre     text,
  rol        text,
  activo     boolean not null default false,
  esfera_id  text,
  esfera     text,
  visto_en   timestamptz not null
);

-- Una sola fila: el acceso a Limenka y la descarga automática.
create table conexion (
  id                  smallint primary key default 1 check (id = 1),
  token_cifrado       text,
  token_guardado_en   timestamptz,
  usuario             text,
  rol                 text,
  esferas             text[] not null default '{}',
  vence_en            timestamptz,
  problema            text,
  auto_activa         boolean not null default true,
  auto_hora           smallint not null default 4 check (auto_hora between 0 and 23),
  auto_desde          date not null default '2019-01-01',
  auto_dias_notas     smallint not null default 90 check (auto_dias_notas between 1 and 730)
);
insert into conexion (id) values (1);

create table descargas (
  id              integer generated always as identity primary key,
  origen          text not null check (origen in ('manual', 'automatica')),
  estado          text not null default 'pendiente'
                  check (estado in ('pendiente', 'en_curso', 'terminada', 'con_fallas', 'fallida', 'cancelada')),
  desde           date not null,
  hasta           date not null,
  notas_desde     date,
  dia_programado  date unique,
  marca           timestamptz not null default now(),
  creado_en       timestamptz not null default now(),
  iniciado_en     timestamptz,
  terminado_en    timestamptz,
  cancelar        boolean not null default false,
  consultas       integer not null default 0,
  ausentes        integer,
  error           text
);
-- Nunca dos descargas vivas a la vez.
create unique index una_descarga_viva on descargas ((true)) where estado in ('pendiente', 'en_curso');

create table descarga_ventanas (
  id             integer generated always as identity primary key,
  descarga_id    integer not null references descargas (id) on delete cascade,
  desde          date not null,
  hasta          date not null,
  con_notas      boolean not null,
  estado         text not null default 'pendiente' check (estado in ('pendiente', 'lista', 'fallida')),
  contactos      integer not null default 0,
  cotizaciones   integer not null default 0,
  seguimientos   integer not null default 0,
  pedidos        integer not null default 0,
  error          text,
  terminado_en   timestamptz
);
create index on descarga_ventanas (descarga_id, estado);

create table sesiones (
  huella     text primary key,
  creada_en  timestamptz not null default now(),
  vence_en   timestamptz not null
);
