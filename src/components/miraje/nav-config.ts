"use client";

import {
  Home,
  MessageSquare,
  FolderOpen,
  Globe,
  Github,
  StickyNote,
  CheckSquare,
  CalendarDays,
  Image as ImageIcon,
  Brain,
  Wrench,
  ChefHat,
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
  { id: "explore", label: "Explore", icon: FolderOpen, group: "workspace", hint: "Browse & edit workspace files" },
  { id: "browser", label: "Browser", icon: Globe, group: "workspace", hint: "Browse the web inside Miraje (experimental)" },
  { id: "brain", label: "Brain", icon: Brain, group: "ai", hint: "What Miraje remembers" },
  { id: "skills", label: "Skills", icon: Wrench, group: "ai", hint: "Tools & instructions Miraje can use" },
  { id: "cookbook", label: "Cookbook", icon: ChefHat, group: "ai", hint: "Local models from HuggingFace" },
  { id: "prompts", label: "Prompts", icon: BookMarked, group: "ai", hint: "Your prompt library" },
  { id: "github", label: "GitHub", icon: Github, group: "workspace", hint: "AI-managed repositories" },
  { id: "notes", label: "Notes", icon: StickyNote, group: "life", hint: "Quick capture wall" },
  { id: "tasks", label: "Tasks", icon: CheckSquare, group: "life", hint: "Todos & goals" },
  { id: "calendar", label: "Calendar", icon: CalendarDays, group: "life", hint: "Your month at a glance" },
  { id: "mail", label: "Mail", icon: Mail, group: "life", hint: "Drafts with AI assist" },
  { id: "gallery", label: "Gallery", icon: ImageIcon, group: "ai", hint: "Generated imagery" },
  { id: "settings", label: "Settings", icon: Settings, group: "system", hint: "Engine, search, theme, data" },
];

export const GROUP_LABELS: Record<NavItem["group"], string> = {
  workspace: "Workspace",
  ai: "Intelligence",
  life: "Life",
  system: "System",
};
