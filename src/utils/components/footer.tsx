import { type ButtonProps, Button } from "@headlessui/react";
import { useUserActivity } from "../hooks/use-user-activity";

type FooterProps = {
  leftContent: React.ReactNode;
  centerContent?: React.ReactNode;
  rightContent: React.ReactNode;
  autoHide?: boolean;
  forceVisible?: boolean;
};

export const Footer = ({
  leftContent,
  rightContent,
  centerContent,
  autoHide = false,
  forceVisible = false,
}: FooterProps) => {
  const { isHidden } = useUserActivity({
    showDelay: 800,
  });

  const shouldHide = autoHide && !forceVisible && isHidden;

  return (
    <footer
      className={`sp-app-footer has-[.cosmos-menu-panel]:pointer-events-auto has-[.cosmos-menu-panel]:opacity-100 ${
        shouldHide ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
    >
      <div className="mx-auto flex items-center justify-between px-2.5 py-1.5 text-sm">
        <div className="flex items-center">{leftContent}</div>
        {centerContent ? (
          <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2">{centerContent}</div>
        ) : null}
        <div className="flex min-w-0 items-center gap-1.5">{rightContent}</div>
      </div>
    </footer>
  );
};

export const FooterButton = ({ children, className, ...props }: ButtonProps) => {
  const extra = typeof className === "string" ? className : "";
  return (
    <Button as={props.as} className={`sp-footer-btn ${extra}`.trim()} {...props}>
      {children}
    </Button>
  );
};
