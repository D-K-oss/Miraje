"use client";

import {
  Home,
  MessageSquare,
  Telescope,
  FileText,
  StickyNote,
  CheckSquare,
  CalendarDays,
  Image as ImageIcon,
  Scale,
  Brain,
  Mail,
  BookMarked,
  Settings,
  type LucideIcon,
} from "lucide-react";
import type { ViewId } from "@/lib/miraje/types";

export interface NavItem {
  id: ViewId;
  label: string;
  icon: LucideIcon;
  group: "workspace" | "life" | "ai" | "system";
  hint: string;
}

export const NAV_ITEMS: NavItem[] = [
  { id: "home", label: "Home", icon: Home, group: "workspace", hint: "Overview & quick actions" },
  { id: "chat", label: "Chat", icon: MessageSquare, group: "workspace", hint: "Talk to Miraje" },
  { id: "research", label: "Deep Research", icon: Telescope, group: "ai", hint: "Multi-step web research" },
  { id: "compare", label: "Compare", icon: Scale, group: "ai", hint: "Blind side-by-side answers" },
  { id: "brain", label: "Brain", icon: Brain, group: "ai", hint: "What Miraje remembers" },
  { id: "prompts", label: "Prompts", icon: BookMarked, group: "ai", hint: "Your prompt library" },
  { id: "documents", label: "Documents", icon: FileText, group: "workspace", hint: "Writing-first editor" },
  { id: "notes", label: "Notes", icon: StickyNote, group: "life", hint: "Quick capture wall" },
  { id: "tasks", label: "Tasks", icon: CheckSquare, group: "life", hint: "Todos & goals" },
  { id: "calendar", label: "Calendar", icon: CalendarDays, group: "life", hint: "Your month at a glance" },
  { id: "mail", label: "Mail", icon: Mail, group: "life", hint: "Drafts with AI assist" },
  { id: "gallery", label: "Gallery", icon: ImageIcon, group: "ai", hint: "Generated imagery" },
  { id: "settings", label: "Settings", icon: Settings, group: "system", hint: "Theme, data, about" },
];

export const GROUP_LABELS: Record<NavItem["group"], string> = {
  workspace: "Workspace",
  ai: "Intelligence",
  life: "Life",
  system: "System",
};
