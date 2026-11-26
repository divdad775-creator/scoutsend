import type { PipelineStage } from "./types";

const STAGE_STYLES: Record<PipelineStage | string, string> = {
    PROSPECT:       "bg-[var(--surface-2)] text-[var(--text-secondary)] border border-[var(--border)]",
    QUALIFIED:      "bg-[var(--red-glow)] text-[var(--red-text)] border border-[var(--border-red)]",
    OUTREACH:       "bg-[var(--accent-glow)] text-[var(--accent)] border border-[var(--accent)]/25",
    ENGAGED:        "bg-[var(--warning-bg)] text-[var(--warning-text)] border border-[var(--warning-border)]",
    HOT:            "bg-[var(--danger-bg)] text-[var(--danger-text)] border border-[var(--danger-border)]",
    MEETING_BOOKED: "bg-[var(--success-bg)] text-[var(--success-text)] border border-[var(--success-border)]",
    DISQUALIFIED:   "bg-[var(--surface-2)] text-[var(--text-muted)] border border-[var(--border)]",
};

const STAGE_LABELS: Record<PipelineStage | string, string> = {
    PROSPECT:       "Prospect",
    QUALIFIED:      "Qualified",
    OUTREACH:       "Outreach",
    ENGAGED:        "Engaged",
    HOT:            "Hot",
    MEETING_BOOKED: "Meeting booked",
    DISQUALIFIED:   "Disqualified",
};

const DEFAULT_STYLE = "bg-[var(--surface-2)] text-[var(--text-secondary)] border border-[var(--border)]";

interface StageBadgeProps {
    stage: string | null | undefined;
}

export function StageBadge({ stage }: StageBadgeProps) {
    const key = stage?.toUpperCase() ?? "PROSPECT";
    const className = STAGE_STYLES[key] ?? DEFAULT_STYLE;
    const label = STAGE_LABELS[key] ?? (stage ?? "Prospect");

    return (
        <span
            className={`inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ${className}`}
        >
            {label}
        </span>
    );
}
