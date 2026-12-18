import { AtSign, Mail, MessageSquare, Phone } from "lucide-react";
import facebookLogo from "../assets/logos/facebook.svg";
import instagramLogo from "../assets/logos/instagram-icon.svg";
import messengerLogo from "../assets/logos/messenger.svg";
import whatsappLogo from "../assets/logos/whatsapp-icon.svg";
import metaLogo from "../assets/logos/meta-icon.svg";

/** Five-petal bloom mark, drawn in currentColor so it sits on any ground. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      {[0, 72, 144, 216, 288].map((r) => (
        <ellipse key={r} cx="16" cy="9.5" rx="4.6" ry="7.2" fill="currentColor" transform={`rotate(${r} 16 16)`} />
      ))}
    </svg>
  );
}

export function Petals({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 32 32" aria-hidden>
      {[0, 72, 144, 216, 288].map((r) => (
        <ellipse key={r} cx="16" cy="9" rx="5.2" ry="8" fill="#fff" transform={`rotate(${r} 16 16)`} />
      ))}
    </svg>
  );
}

export function Sparkline({ data, width = 96, height = 30 }: { data: number[]; width?: number; height?: number }) {
  if (data.length < 2) return null;
  const max = Math.max(...data, 1);
  const min = Math.min(...data, 0);
  const step = width / (data.length - 1);
  const y = (v: number) => height - 2 - ((v - min) / (max - min || 1)) * (height - 4);
  const pts = data.map((v, i) => `${(i * step).toFixed(1)},${y(v).toFixed(1)}`);
  return (
    <svg className="spark" width={width} height={height} aria-hidden>
      <path d={`M0,${height} L${pts.join(" L")} L${width},${height} Z`} fill="var(--accent-soft)" />
      <polyline className="spark-line" points={pts.join(" ")} />
      <circle cx={(data.length - 1) * step} cy={y(data[data.length - 1])} r="2.6" fill="var(--accent)" />
    </svg>
  );
}

/** Progress ring for goals. Uses the theme accent on a sunk track. */
export function Ring({ value, max, size = 118, label }: { value: number; max: number; size?: number; label: string }) {
  const r = size / 2 - 9;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(1, max ? value / max : 0));
  return (
    <div className="ring-wrap" style={{ width: size, height: size }} role="img" aria-label={`${label}: ${value} of ${max}`}>
      <svg width={size} height={size} style={{ transform: "rotate(-90deg)" }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-sunk)" strokeWidth="9" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="9"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct)}
          style={{ transition: "stroke-dashoffset 0.9s cubic-bezier(0.2,0.7,0.2,1)" }}
        />
      </svg>
      <div className="center">
        <b>
          {value}
          <span style={{ fontSize: 13, opacity: 0.8 }}>/{max}</span>
        </b>
        <span>{label}</span>
      </div>
    </div>
  );
}

export const CHANNEL_NAMES: Record<string, string> = { SMS: "SMS", Email: "Email", FB: "Messenger", IG: "Instagram", WhatsApp: "WhatsApp", Call: "Call", "Live chat": "Live chat" };

/** Real brand logos (gilbarbara/logos, CC0, via taste-skill icons). Each mark is its owner's trademark. */
export const LOGOS = { facebook: facebookLogo, instagram: instagramLogo, messenger: messengerLogo, whatsapp: whatsappLogo, meta: metaLogo } as const;
export function BrandLogo({ name, size = 16 }: { name: keyof typeof LOGOS; size?: number }) {
  return <img className="brand-logo" src={LOGOS[name]} width={size} height={size} alt="" aria-hidden />;
}

export function ChannelIcon({ channel, size = 12 }: { channel: string; size?: number }) {
  const p = { size, "aria-hidden": true } as const;
  if (channel === "IG") return <BrandLogo name="instagram" size={size} />;
  if (channel === "FB") return <BrandLogo name="messenger" size={size} />;
  if (channel === "WhatsApp") return <BrandLogo name="whatsapp" size={size} />;
  if (channel === "Email") return <Mail {...p} />;
  if (channel === "Call") return <Phone {...p} />;
  if (channel === "SMS") return <MessageSquare {...p} />;
  return <AtSign {...p} />;
}

export function ChannelBadge({ channel }: { channel: string }) {
  return (
    <span className={`ch ${channel}`}>
      <ChannelIcon channel={channel} /> {CHANNEL_NAMES[channel] ?? channel}
    </span>
  );
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" className={`toggle ${on ? "on" : ""}`} role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)} />;
}
