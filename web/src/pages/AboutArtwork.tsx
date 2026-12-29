import { useId, type PointerEvent } from 'react';

const layerOutline =
  'M-175 -22 Q-190 -30 -175 -38 L-12 -121 Q0 -127 12 -121 L175 -38 Q190 -30 175 -22 L12 62 Q0 68 -12 62 Z';

export function HeroShield() {
  const dots = useId();

  function followPointer(event: PointerEvent<SVGSVGElement>) {
    if (event.pointerType !== 'mouse' ||
        !matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)').matches) return;
    const svg = event.currentTarget;
    const bounds = svg.getBoundingClientRect();
    svg.style.setProperty('--shield-x', ((event.clientX - bounds.left) / bounds.width - 0.5) * 5 + 'px');
    svg.style.setProperty('--shield-y', ((event.clientY - bounds.top) / bounds.height - 0.5) * 4 + 'px');
  }

  return (
    <svg
      className="about-shield"
      viewBox="0 0 500 380"
      role="img"
      aria-label="A shield and checkmark on three stacked layers"
      onPointerMove={followPointer}
      onPointerLeave={({ currentTarget }) => {
        currentTarget.style.removeProperty('--shield-x');
        currentTarget.style.removeProperty('--shield-y');
      }}
    >
      <defs>
        <pattern id={dots} width="16" height="16" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1.3" fill="#aec4ec" />
        </pattern>
      </defs>
      <rect width="500" height="380" fill={'url(#' + dots + ')'} />
      <g transform="translate(250 182)">
        {[64, 32, 0].map((y, index) => (
          <g key={y} transform={'translate(0 ' + y + ')'} className="shield-layer">
            <g className="shield-depth">
              <g className="shield-rise">
                <path d={layerOutline} fill={['#afcafa', '#e9f2ff', '#002994'][index]} stroke="#002994" strokeWidth="2" />
                {index === 2 && (
                  <g fill="none" stroke="white" strokeLinecap="round">
                    <path className="shield-outline" pathLength="1" strokeWidth="5"
                      d="M-68 -37 L-6 -72 69 -39 65 -22 Q55 2 10 9 Q-39 1 -68 -37Z" />
                    <path className="shield-tick" pathLength="1" strokeWidth="7" d="M-25 -32 L-1 -19 33 -40" />
                  </g>
                )}
              </g>
            </g>
          </g>
        ))}
      </g>
    </svg>
  );
}

export function MandateIllustration() {
  return (
    <svg className="about-diagram" viewBox="0 0 400 240" aria-hidden="true">
      <rect x="14" y="10" width="372" height="220" rx="14" className="diagram-paper" />
      <path d="M34 51H366" className="diagram-rule" />
      <text x="36" y="38" className="diagram-title">Shopping mandate</text>
      {[
        ['Spending limit', '$25'],
        ['Approved websites', 'Selected'],
        ['Quantity', '1 item'],
        ['Add-ons', 'Excluded'],
      ].map(([label, value], index) => (
        <g key={label} transform={'translate(0 ' + (76 + index * 37) + ')'}>
          <g className={'diagram-step step-' + index}>
            <text x="36" y="8">{label}</text>
            <text x="363" y="8" textAnchor="end" className="diagram-value">{value}</text>
            <path d="M36 20H364" className="diagram-rule" />
          </g>
        </g>
      ))}
      <path d="m340 31 6 6 13-14" className="diagram-check diagram-step step-4" />
    </svg>
  );
}

export function DecisionIllustration() {
  return (
    <svg className="about-diagram" viewBox="0 0 400 240" aria-hidden="true">
      <rect x="18" y="93" width="96" height="54" rx="9" className="diagram-paper" />
      <text x="66" y="125" textAnchor="middle" className="diagram-title">Offer</text>
      <path d="M114 120h41m0-70v140m0-140h26m-26 70h26m-26 70h26" className="diagram-wire" />
      {[
        ['Eligible for approval', 'eligible', 'm198 50 4 4 8-9'],
        ['Needs more information', 'review', 'M204 115v6m0 4v1'],
        ['Blocked', 'blocked', 'm199 185 10 10m0-10-10 10'],
      ].map(([label, state, path], index) => (
        <g key={state} className={'diagram-step step-' + index + ' decision-' + state}>
          <rect x="181" y={25 + index * 70} width="201" height="50" rx="9" />
          <path d={path} fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <text x="221" y={56 + index * 70}>{label}</text>
        </g>
      ))}
    </svg>
  );
}

export function ApprovalIllustration() {
  return (
    <svg className="about-diagram" viewBox="0 0 400 240" aria-hidden="true">
      <rect x="15" y="28" width="176" height="135" rx="12" className="diagram-paper" />
      <text x="34" y="61" className="diagram-title">Reviewed offer</text>
      <path d="M34 76H172" className="diagram-rule" />
      <text x="34" y="106">Price</text>
      <text x="172" y="106" textAnchor="end" className="diagram-value">$21.25</text>
      <text x="34" y="137">Seller</text>
      <text x="172" y="137" textAnchor="end" className="diagram-value">Store A</text>
      <path d="M191 95h42" className="diagram-wire" />
      <g className="diagram-step step-1">
        <rect x="232" y="41" width="152" height="108" rx="12" className="diagram-blue" />
        <path d="M300 85v-5a8 8 0 1 1 16 0v5m-20 0h24v18h-24z" className="diagram-icon" />
        <text x="308" y="128" textAnchor="middle" className="diagram-value">Approval</text>
      </g>
      <g className="diagram-step step-3">
        <path d="M102 164v24h18" className="diagram-wire" />
        <text x="128" y="194" className="diagram-value">Changed terms?</text>
        <text x="128" y="217">Evaluate the offer again</text>
      </g>
    </svg>
  );
}

export function BrowserIllustration() {
  return (
    <svg className="about-diagram" viewBox="0 0 400 240" aria-hidden="true">
      <rect x="14" y="16" width="372" height="207" rx="14" className="diagram-paper" />
      <path d="M14 53h372" className="diagram-rule" />
      <path d="M32 35h1m11 0h1m11 0h1" stroke="#8ba5cf" strokeWidth="4" strokeLinecap="round" />
      <rect x="80" y="26" width="244" height="18" rx="5" className="diagram-blue" />
      <rect x="35" y="76" width="119" height="123" rx="8" className="diagram-blue" />
      <path d="M79 127a16 16 0 1 1 32 0v24a16 16 0 1 1-32 0zm16-15v20" className="diagram-icon" />
      <path d="M177 85h97m-97 20h73m-73 21h49" className="diagram-rule" />
      <g className="diagram-step step-2">
        <rect x="173" y="143" width="195" height="57" rx="9" className="diagram-blue" />
        <path d="m192 170 6 6 11-13" className="diagram-check" />
        <text x="220" y="177" className="diagram-value">Check this product</text>
      </g>
    </svg>
  );
}
