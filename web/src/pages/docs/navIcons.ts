// The icon whitelist of `system/nav` (lib/navDoc.ts NAV_ICONS) as static lucide imports.
import { BookOpen, Briefcase, Code, Dumbbell, FlaskConical, GraduationCap, Heart, Lightbulb, Notebook, Plane, Star, Users, Wallet, type LucideIcon } from 'lucide-react'
import { Folder } from '../../ui/icons'

export const NAV_ICON_MAP: Record<string, LucideIcon> = {
  folder: Folder, 'book-open': BookOpen, dumbbell: Dumbbell, 'flask-conical': FlaskConical, code: Code, 'graduation-cap': GraduationCap, notebook: Notebook,
  heart: Heart, briefcase: Briefcase, lightbulb: Lightbulb, wallet: Wallet, plane: Plane, users: Users, star: Star,
}
