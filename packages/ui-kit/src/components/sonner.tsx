import CircleCheckIcon from "lucide-react/icons/circle-check"
import InfoIcon from "lucide-react/icons/info"
import Loader2Icon from "lucide-react/icons/loader-circle"
import OctagonXIcon from "lucide-react/icons/octagon-x"
import TriangleAlertIcon from "lucide-react/icons/triangle-exclamation-point"
import { Toaster as Sonner, type ToasterProps } from "sonner"

const Toaster = ({ ...props }: ToasterProps) => {
  // The page's own choice (<html data-theme>), or the person's system.
  const forced = document.documentElement.dataset.theme
  const theme = forced === "light" || forced === "dark" ? forced : "system"

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
