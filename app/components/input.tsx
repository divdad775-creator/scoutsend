"use client";

import { useState } from "react";

interface InputFieldProps {
    id: string;
    label: string;
    type?: string;
    placeholder?: string;
    value: string;
    onChange: (v: string) => void;
    onBlur?: () => void;
    error?: string;
    autoComplete?: string;
    rightSlot?: React.ReactNode;
    valid?: boolean;
}

export function InputField({
    id,
    label,
    type = "text",
    placeholder,
    value,
    onChange,
    onBlur,
    error,
    autoComplete,
    rightSlot,
    valid,
}: InputFieldProps) {
    const [focused, setFocused] = useState(false);

    const borderColor = focused
        ? "var(--border-red)"
        : error
            ? "var(--danger-border)"
            : valid
                ? "var(--success-border)"
                : "var(--border)";

    const focusShadow = "0 0 0 3px var(--red-glow)";
    const validShadow = "0 0 0 3px var(--success-bg)";
    const errorShadow = "0 0 0 3px var(--danger-bg)";
    const restShadow = "none";

    const currentShadow = focused ? focusShadow : error ? errorShadow : valid ? validShadow : restShadow;
    const errorId = `${id}-error`;

    return (
        <div>
            <label
                htmlFor={id}
                style={{
                    display: "block",
                    fontSize: 11,
                    fontWeight: 700,
                    color: "var(--text-secondary)",
                    marginBottom: 7,
                    letterSpacing: "0.06em",
                    textTransform: "uppercase" as const,
                    fontFamily: "var(--font-display)",
                }}
            >
                {label}
            </label>
            <div style={{ position: "relative" }}>
                <input
                    id={id}
                    type={type}
                    placeholder={placeholder}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    onFocus={() => setFocused(true)}
                    onBlur={() => {
                        setFocused(false);
                        onBlur?.();
                    }}
                    autoComplete={autoComplete}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? errorId : undefined}
                    style={{
                        width: "100%",
                        height: 44,
                        background: "var(--surface)",
                        border: `1px solid ${borderColor}`,
                        borderRadius: 10,
                        color: "var(--text-primary)",
                        fontFamily: "var(--font-body)",
                        fontSize: 14,
                        padding: rightSlot ? "0 40px 0 14px" : "0 14px",
                        outline: "none",
                        transition: "border-color 0.2s, box-shadow 0.2s",
                        boxShadow: currentShadow,
                    }}
                />
                {rightSlot && (
                    <div
                        style={{
                            position: "absolute",
                            right: 8,
                            top: "50%",
                            transform: "translateY(-50%)",
                        }}
                    >
                        {rightSlot}
                    </div>
                )}
            </div>
            {error && (
                <p id={errorId} role="alert" style={{ fontSize: 12, color: "var(--danger-text)", marginTop: 5 }}>{error}</p>
            )}
        </div>
    );
}