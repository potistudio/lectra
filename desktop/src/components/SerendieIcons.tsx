import {
  ChevronsDown,
  ChevronsUp,
  ChevronsUpDown,
  type LucideProps,
} from "lucide-react";

// Preserve Serendie UI's icon imports while drawing them with Lucide in the desktop app.
export {
  ArrowRight as SerendieSymbolArrowRight,
  CalendarDays as SerendieSymbolCalendar,
  Check as SerendieSymbolCheck,
  ChevronDown as SerendieSymbolChevronDown,
  ChevronLeft as SerendieSymbolChevronLeft,
  ChevronRight as SerendieSymbolChevronRight,
  CircleAlert as SerendieSymbolAlertCircle,
  CircleAlert as SerendieSymbolAlertCircleFilled,
  CircleCheck as SerendieSymbolCheckCircleFilled,
  CircleUser as SerendieSymbolUserCircle,
  Ellipsis as SerendieSymbolMoreHorizontal,
  Eye as SerendieSymbolEye,
  EyeOff as SerendieSymbolEyeHidden,
  Menu as SerendieSymbolMenu,
  Search as SerendieSymbolMagnifyingGlass,
  X as SerendieSymbolClose,
} from "lucide-react";

const sortIcons = {
  "chevron-double-down": ChevronsDown,
  "chevron-double-up": ChevronsUp,
  "chevron-up-down": ChevronsUpDown,
};

export function SerendieSymbol({ name, ...props }: LucideProps & { name: keyof typeof sortIcons }) {
  const Icon = sortIcons[name];
  return <Icon aria-hidden="true" {...props} />;
}
