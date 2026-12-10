import React, { useMemo } from "react";
import { Badge, Banner, Button, IconButton, Select } from "@serendie/ui";
import { SerendieSymbol } from "@serendie/symbols";

export type SymbolName = React.ComponentProps<typeof SerendieSymbol>["name"];

export type IconSize = "xs" | "sm" | "md" | "lg";

interface SymIconProps {
  name: SymbolName;
  size?: IconSize;
  variant?: "outlined" | "filled";
  className?: string;
}

/**
 * Serendie Symbols wrapper whose dimensions come strictly from design-token CSS classes.
 */
export const SymIcon: React.FC<SymIconProps> = ({
  name,
  size = "sm",
  variant = "outlined",
  className,
}) => (
  <SerendieSymbol
    name={name}
    variant={variant}
    className={`sd-icon sd-icon-${size}${className ? ` ${className}` : ""}`}
    aria-hidden="true"
  />
);

export interface SelectOption {
  label: string;
  value: string;
  disabled?: boolean;
}

interface SerendieSelectProps {
  items: SelectOption[];
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  size?: "small" | "medium";
  className?: string;
  ariaLabel?: string;
  id?: string;
}

const EMPTY_SENTINEL = "__lectra_empty__";

/**
 * Single-value adapter around @serendie/ui Select (Ark UI expects string[] and non-empty keys).
 */
export const SerendieSelect: React.FC<SerendieSelectProps> = ({
  items,
  value,
  onChange,
  label,
  placeholder,
  disabled = false,
  size = "small",
  className,
  ariaLabel,
  id,
}) => {
  const mappedItems = useMemo(
    () =>
      items.map((item) => ({
        label: item.label,
        value: item.value === "" ? EMPTY_SENTINEL : item.value,
      })),
    [items]
  );

  const disabledSet = useMemo(
    () =>
      new Set(
        items
          .filter((item) => item.disabled)
          .map((item) => (item.value === "" ? EMPTY_SENTINEL : item.value))
      ),
    [items]
  );

  const selectedKey = value === "" ? EMPTY_SENTINEL : value;
  const hasMatch = mappedItems.some((item) => item.value === selectedKey);

  const selectElement = (
    <Select
      id={id}
      size={size}
      placeholder={placeholder}
      disabled={disabled}
      items={mappedItems}
      value={hasMatch ? [selectedKey] : []}
      className={className ? `sd-select-control ${className}` : "sd-select-control"}
      aria-label={ariaLabel ?? label}
      onValueChange={(details) => {
        const picked = details.value[0];
        if (picked === undefined) return;
        if (disabledSet.has(picked)) return;
        onChange(picked === EMPTY_SENTINEL ? "" : picked);
      }}
    />
  );

  if (!label) return selectElement;

  return (
    <div className="sd-select-field-wrap">
      <span className="sd-field-label">{label}</span>
      {selectElement}
    </div>
  );
};

export type StatusTone = "neutral" | "primary" | "positive" | "notice" | "negative";

const BADGE_COLOR_BY_TONE: Record<
  StatusTone,
  React.ComponentProps<typeof Badge>["styleColor"]
> = {
  neutral: "gray-subtle",
  primary: "red-subtle",
  positive: "green-subtle",
  notice: "yellow-subtle",
  negative: "red",
};

interface StatusBadgeProps {
  tone?: StatusTone;
  size?: "small" | "medium" | "large";
  icon?: SymbolName;
  pulse?: boolean;
  tabular?: boolean;
  className?: string;
  children: React.ReactNode;
}

export const StatusBadge: React.FC<StatusBadgeProps> = ({
  tone = "neutral",
  size = "medium",
  icon,
  pulse = false,
  tabular = false,
  className,
  children,
}) => {
  const extraClass = [
    "sd-status-badge",
    tone === "primary" ? "sd-badge-theme-primary" : "",
    tabular ? "tabular-nums" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Badge size={size} styleColor={BADGE_COLOR_BY_TONE[tone]} className={extraClass}>
      {pulse && <span className="pulse-dot" aria-hidden="true" />}
      {icon && <SymIcon name={icon} size="xs" />}
      <span>{children}</span>
    </Badge>
  );
};

interface DismissibleBannerProps {
  type: "information" | "warning" | "error";
  title: string;
  description: string;
  icon?: SymbolName;
  onDismiss?: () => void;
}

export const DismissibleBanner: React.FC<DismissibleBannerProps> = ({
  type,
  title,
  description,
  icon,
  onDismiss,
}) => (
  <div className="sd-banner-wrap" role={type === "error" ? "alert" : "status"}>
    <Banner
      type={type}
      title={title}
      description={description}
      icon={icon ? <SymIcon name={icon} size="md" /> : undefined}
      className="sd-banner-fill"
    />
    {onDismiss && (
      <IconButton
        shape="rectangle"
        styleType="ghost"
        size="small"
        icon={<SymIcon name="close" size="sm" />}
        onClick={onDismiss}
        aria-label="Close"
        className="sd-banner-close"
      />
    )}
  </div>
);

interface DangerButtonProps {
  size?: "small" | "medium";
  leftIcon?: React.ReactElement;
  disabled?: boolean;
  isLoading?: boolean;
  type?: "button" | "submit" | "reset";
  className?: string;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  "aria-label"?: string;
  title?: string;
  children?: React.ReactNode;
}

export const DangerButton: React.FC<DangerButtonProps> = ({ className, ...props }) => (
  <Button
    styleType="filled"
    className={`sd-btn-danger${className ? ` ${className}` : ""}`}
    {...props}
  />
);
