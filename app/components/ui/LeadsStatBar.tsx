import type { LeadsSummary } from "./types";

export function LeadsStatBar({ showing, total, highPriority, avgScore, replied, replyRate }: LeadsSummary) {
    const stats: { label: string; value: number | null; suffix?: string }[] = [
        { label: "Showing",       value: showing,      suffix: `of ${total}` },
        { label: "High priority", value: highPriority                        },
        { label: "Avg score",     value: avgScore                            },
        { label: "Replied",       value: replied,      suffix: `${replyRate}%` },
    ];

    return (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {stats.map((stat) => (
                <div key={stat.label} className="rounded-lg bg-[var(--surface)] border border-[var(--border)] p-4">
                    <p className="text-sm text-[var(--text-secondary)]">{stat.label}</p>
                    {stat.value === null ? (
                        <p className="mt-1 animate-pulse text-2xl font-semibold text-[var(--text-muted)] motion-reduce:animate-none">
                            —
                        </p>
                    ) : (
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-[var(--text-primary)]">
                            {stat.value}
                            {stat.suffix && (
                                <span className="ml-1 text-sm font-normal text-[var(--text-muted)]">
                                    {stat.suffix}
                                </span>
                            )}
                        </p>
                    )}
                </div>
            ))}
        </div>
    );
}
