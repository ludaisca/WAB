"use client";

import { ARCHIVED } from "@/lib/archived-features";
import { useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import {
  LayoutDashboard,
  Settings,
  MessageSquare,
  Bot,
  Megaphone,
  Users,
  BarChart3,
  FileText,
  Contact,
  Phone,
  Target,
  Sparkles,
  DatabaseBackup,
  FileSpreadsheet,
  Handshake,
  Workflow,
} from "lucide-react";
import { AppShell, type NavItem, type NavGroup } from "@/app/components/ui/app-shell";
import { Banner } from "@/app/components/ui/banner";
import { ChatDraftProvider } from "@/app/components/whatsapp/chat-drafts";
import { NotificationBell } from "@/app/components/ui/notification-bell";

export function DashboardShell({
  children,
  businessName,
}: {
  children: React.ReactNode;
  businessName?: string | null;
}) {
  const { data: session } = useSession();
  const role = session?.user?.role;
  const isAdmin = role === "admin";
  const isEjecutivo = role === "ejecutivo";

  // Visible para TODOS los roles (no solo admin) — un ejecutivo viendo el
  // chat durante una restauración también debe saber por qué los datos
  // pueden verse inconsistentes momentáneamente. Poll ligero, mismo cadence
  // que la campanita de notificaciones.
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  useEffect(() => {
    if (!session?.user?.id) return;
    let cancelled = false;
    const check = () => {
      fetch("/api/system/maintenance-status")
        .then((r) => r.json())
        .then((d) => { if (!cancelled) setMaintenanceMode(!!d.maintenanceMode); })
        .catch(() => {});
    };
    check();
    const interval = setInterval(check, 25000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [session?.user?.id]);

  const NAV: (NavItem | NavGroup)[] = isEjecutivo
    ? [
        {
          title: "Mensajería",
          items: [
            { href: "/whatsapp/chat",      label: "Chats",           icon: MessageSquare },
            { href: "/whatsapp/contactos", label: "Contactos",       icon: Contact },
          ],
        },
        {
          title: "Ajustes",
          items: [
            { href: "/configuracion",      label: "Configuración",   icon: Settings, exact: true },
          ],
        },
      ]
    : [
        {
          title: "Análisis",
          items: [
            { href: "/dashboard",               label: "Panel",            icon: LayoutDashboard, exact: true },
            { href: "/estadisticas",            label: "Estadísticas",     icon: BarChart3, exact: true },
            // Reportes y CRM Ejecutivos vivían en "Ajustes" — ninguno de los
            // dos es configuración del sistema, son herramientas de análisis
            // (reportes .xlsx / dashboard en vivo; comparativa IA vs.
            // resultado real de otro CRM), así que se agrupan aquí en vez de
            // quedar mezclados con Usuarios/Backups/Configuración.
            ...(isAdmin && !ARCHIVED.reportes
              ? [{ href: "/reportes" as const, label: "Reportes", icon: FileSpreadsheet as React.ElementType }]
              : []),
            ...(isAdmin && !ARCHIVED.crmEjecutivos
              ? [{ href: "/crm-ejecutivos" as const, label: "CRM Ejecutivos", icon: Handshake as React.ElementType }]
              : []),
          ],
        },
        {
          title: "Mensajería",
          items: [
            { href: "/whatsapp/chat",           label: "Bandeja de Chats", icon: MessageSquare },
            ...(isAdmin ? [{ href: "/whatsapp/contactos" as const, label: "Contactos", icon: Contact as React.ElementType }] : []),
          ],
        },
        {
          title: "Automatización",
          items: [
            ...(isAdmin ? [{ href: "/whatsapp/bots" as const, label: "Bots IA", icon: Bot as React.ElementType }] : []),
            { href: "/whatsapp/calificadores",  label: "Calificadores de Leads", icon: Target },
          ],
        },
        ...(isAdmin && !ARCHIVED.asistenteIa
          ? [{
              title: "Asistente",
              items: [{ href: "/asistente-ia" as const, label: "Asistente IA", icon: Sparkles as React.ElementType }],
            }]
          : []),
        {
          title: "Canales",
          items: [
            { href: "/whatsapp/cuentas",        label: "Cuentas WhatsApp", icon: Phone },
          ],
        },
        {
          title: "Difusión",
          items: [
            { href: "/whatsapp/plantillas",     label: "Plantillas",       icon: FileText },
          ],
        },
        {
          // Antes "Campañas Masivas" y la automatización de leads (Facebook
          // Ads) vivían como pestañas dentro de una sola página/ítem de nav —
          // ahora son rutas propias, agrupadas aquí como sub-elementos para
          // que la diferencia (envío manual vs. automático) sea explícita
          // desde el sidebar y no solo dentro de la página.
          title: "Campañas",
          items: [
            { href: "/whatsapp/campanas",                label: "Campañas Masivas", icon: Megaphone },
            { href: "/whatsapp/campanas/automatizacion",  label: "Facebook Ads",     icon: Workflow },
          ],
        },
        {
          title: "Ajustes",
          items: [
            ...(isAdmin
              ? [{ href: "/usuarios" as const,  label: "Usuarios",         icon: Users as React.ElementType, exact: true }]
              : []),
            ...(isAdmin
              ? [{ href: "/configuracion/backups" as const, label: "Backups", icon: DatabaseBackup as React.ElementType }]
              : []),
            { href: "/configuracion",           label: "Configuración",    icon: Settings, exact: true },
          ],
        },
      ];

  return (
    <>
      <AppShell nav={NAV} accent="accent" collapsible brand={businessName || undefined} headerRight={<NotificationBell />}
        statusBanner={maintenanceMode ? <Banner tone="warning" title="Sistema en mantenimiento">Las operaciones están en pausa mientras se restaura el respaldo. Conservamos tus borradores para que puedas continuar al terminar.</Banner> : undefined}>
        <ChatDraftProvider key={session?.user?.id ?? "anonymous"} userId={session?.user?.id ?? "anonymous"}>{children}</ChatDraftProvider>
      </AppShell>
    </>
  );
}
