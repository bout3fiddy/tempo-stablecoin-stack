import type { CSSProperties } from 'react'

/**
 * The landing's one decoration: a coyote banks his savings, pays fees on the fees in a barrel,
 * waits 3–5 business days, then pays at DEMO and rockets off with everything. Hand-drawn ink on
 * the surface it sits on (--la-ink, --la-paper), so it follows the theme; aria-hidden, since the
 * showcase heading carries the meaning. Styles and motion: design/landing-art.css. All motion is
 * CSS on a 6 s cycle, so reduced motion and paused animations leave a complete still frame.
 */

/** Custom properties and per-element timing, typed for React's style prop. */
const vars = (v: Record<string, string>) => v as CSSProperties

/** The receipt strip's text: one 46-character unit (149.04 user units at 5.4px mono), thrice. */
const FEES = 'fee wire fee monthly fee paper fee fee on fee '.repeat(3).trim()

/** Six positions, one unit apart in sixths: the printer advances a step every half second. */
const PRINT_OFFSETS = [0, 1, 2, 3, 4, 5].map((i) => Number((-149.04 + i * 24.84).toFixed(2)))

function ArtDefsFilters() {
  return (
    <>
      <filter id="landing-art-boil-a" x="-2%" y="-5%" width="104%" height="110%">
        <feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves="2" seed="7" result="n" />
        <feDisplacementMap in="SourceGraphic" in2="n" scale="2.6" xChannelSelector="R" yChannelSelector="G" />
      </filter>
      <filter id="landing-art-boil-b" x="-2%" y="-5%" width="104%" height="110%">
        <feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves="2" seed="19" result="n" />
        <feDisplacementMap in="SourceGraphic" in2="n" scale="2.6" xChannelSelector="R" yChannelSelector="G" />
      </filter>
      <filter id="landing-art-boil-c" x="-2%" y="-5%" width="104%" height="110%">
        <feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves="2" seed="31" result="n" />
        <feDisplacementMap in="SourceGraphic" in2="n" scale="2.6" xChannelSelector="R" yChannelSelector="G" />
      </filter>
      <pattern id="landing-art-hatch" width="4.5" height="4.5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <line className="la-hatch-line" x1="0" y1="0" x2="0" y2="4.5" />
      </pattern>
      <path id="landing-art-strip" d="M 245,285 C 262,289 258,306 276,309 C 296,312 302,300 316,312 C 328,322 318,330 334,334 C 348,338 342,350 354,354 C 364,357 368,346 375,333" />
    </>
  )
}

function ArtDefsSymbols() {
  return (
    <>
      {/* Coyote head, facing right; origin at the neck. */}
      <g id="landing-art-head">
        <path className="la-shape" d="M -6,-10 L -10,-28 L 0,-15 Z" />
        <path className="la-shape" d="M -1,-15 L 1,-31 L 7,-15 Z" />
        <path className="la-line la-hair" d="M 1.6,-18 L 2.1,-26" />
        <path className="la-shape" d="M -4,1 C -9,-6 -7,-16 2,-17 C 8,-17.5 12,-14 22,-11 C 27,-9.5 27.5,-5 23,-4.5 C 17,-4 11,-2.5 6,-0.5 C 2,1 -1,3 -4,1 Z" />
        <circle className="la-solid" cx="24.6" cy="-8" r="2.1" />
        <path className="la-line la-hair" d="M -6,-3 l -3,1.5 l 2.5,0.8 l -2,2" />
      </g>
      {/* Money sack; origin at the knot. */}
      <g id="landing-art-sack">
        <path className="la-shape" d="M -3,1 C -1,5 3,6 6,12 C 10,20 6,30 -4,30 C -16,30 -19,20 -14,12 C -11,7 -6,5 -5,1 Z" />
        <path className="la-line la-thin" d="M -4,1 L -8,-3 M -4,1 L 0,-4" />
        <path className="la-line la-thin" d="M -6.5,4 Q -4,6 -1.5,4" />
        <text className="la-text la-sign" x="-4" y="24" fontSize="12" textAnchor="middle">$</text>
      </g>
      {/* Vulture, facing right; origin at the feet. */}
      <g id="landing-art-vulture">
        <path className="la-line la-thin" d="M -9,-4 L -14,0 M -8,-2 L -12,2" />
        <path className="la-shape" d="M -2,-1 C -10,-3 -12,-13 -6,-17 C -1,-20 6,-16 6,-9 C 6,-5 3,-1 -2,-1 Z" />
        <path className="la-line la-thin" d="M -8,-14 C -6,-8 -3,-5 2,-4" />
        <path className="la-line" d="M 1,-17 C 0,-23 3,-27 6,-26" />
        <path className="la-shape la-thin" d="M -3,-16.5 L -1.5,-20 L 0.5,-17.5 L 2.5,-20.5 L 4,-16.5 Z" />
        <circle className="la-shape" cx="7" cy="-26" r="3" />
        <path className="la-solid" d="M 9.5,-27 C 12.5,-26.5 13,-23.5 11,-22.5 L 10.5,-24.5 Z" />
        <circle className="la-solid" cx="7.6" cy="-26.8" r="0.7" />
        <path className="la-line la-thin" d="M -2,-1 L -2,0.5 M 2,-2 L 2,0.5" />
      </g>
      {/* Crate; origin at the top left, 30 × 26. */}
      <g id="landing-art-crate">
        <rect className="la-shape" x="0" y="0" width="30" height="26" />
        <path className="la-line la-hair" d="M 3,3 L 27,3 L 27,23 L 3,23 Z M 3,23 L 27,3" />
      </g>
      {/* A music note. */}
      <g id="landing-art-note">
        <ellipse className="la-solid" cx="0" cy="0" rx="2.3" ry="1.6" transform="rotate(-20)" />
        <path className="la-line la-thin" d="M 2,-0.6 L 2,-9 L 5.5,-7" />
      </g>
      {/* One bank column. */}
      <g id="landing-art-column">
        <rect className="la-shape" x="131" y="305" width="18" height="10" />
        <rect className="la-shape" x="134" y="212" width="12" height="93" />
        <rect className="la-shape" x="130" y="205" width="20" height="7" />
        <path className="la-line la-hair" d="M 138,215 L 138,302 M 142,215 L 142,302" />
      </g>
    </>
  )
}

function SkyAndGround() {
  return (
    <>
      <g>
        <g className="la-rays">
          <path className="la-line la-thin" d="M 611,70 L 618,70 M 607,82.3 L 612.7,86.5 M 596.5,90 L 598.7,96.6 M 583.5,90 L 581.3,96.6 M 573,82.3 L 567.3,86.5 M 569,70 L 562,70 M 573,57.7 L 567.3,53.5 M 583.5,50 L 581.3,43.4 M 596.5,50 L 598.7,43.4 M 607,57.7 L 612.7,53.5" />
        </g>
        <circle className="la-shape" cx="590" cy="70" r="15" />
        <g className="la-blink">
          <circle className="la-solid" cx="585" cy="67" r="1.1" />
          <circle className="la-solid" cx="595" cy="67" r="1.1" />
        </g>
        <path className="la-line la-thin" d="M 585,75 Q 590,78 595,75" />
        <g className="la-drift">
          <path className="la-line la-thin la-frame-a" style={vars({ '--la-frame': '0.6s' })} d="M 418,92 q 3.5,-4 7,0 q 3.5,-4 7,0 M 440,102 q 3,-3.5 6,0 q 3,-3.5 6,0" />
          <path className="la-line la-thin la-frame-b" style={vars({ '--la-frame': '0.6s' })} d="M 418,90 q 3.5,3 7,1 q 3.5,-2 7,-1 M 440,100 q 3,2.5 6,1 q 3,-1.5 6,-1" />
        </g>
      </g>
      <path className="la-line" d="M 0,360 C 120,357 220,362 340,360 S 560,357 680,361 S 880,358 1000,360" />
      <path className="la-line la-hair" d="M 18,371 l 9,0 M 76,377 l 5,0 M 168,374 l 10,0 M 262,379 l 6,0 M 418,372 l 8,0 M 470,379 l 5,0 M 610,374 l 10,0 M 690,379 l 6,0 M 860,373 l 9,0 M 950,378 l 6,0" />
      <path className="la-dots" d="M 404,367 C 440,369 468,365 498,367" />
      <path className="la-dots" d="M 546,367 C 620,369 690,365 752,367" />
    </>
  )
}

function BankBuilding() {
  return (
    <g>
      <rect className="la-shape" x="95" y="345" width="250" height="15" />
      <rect className="la-shape" x="107" y="330" width="226" height="15" />
      <rect className="la-shape" x="119" y="315" width="202" height="15" />
      <text className="la-text la-fine" x="338" y="355.5" textAnchor="end">*fees apply</text>
      <rect className="la-shape" x="126" y="205" width="188" height="110" />
      <rect className="la-hatch" style={vars({ fill: 'url(#landing-art-hatch)' })} x="196" y="238" width="48" height="77" />
      <path className="la-line" d="M 192,238 L 248,238" />
      <use href="#landing-art-column" />
      <use href="#landing-art-column" x="38" />
      <use href="#landing-art-column" x="122" />
      <use href="#landing-art-column" x="160" />
      <rect className="la-shape" x="115" y="186" width="210" height="19" />
      <text className="la-text la-sign" x="223" y="200.5" fontSize="13" textAnchor="middle" letterSpacing="7">BANK</text>
      <rect className="la-shape" x="108" y="180" width="224" height="6" />
      <path className="la-shape" d="M 108,180 L 220,138 L 332,180 Z" />
      <circle className="la-shape la-thin" cx="220" cy="166" r="8" />
      <text className="la-text la-sign" x="220" y="170" fontSize="11" textAnchor="middle">$</text>
      <path className="la-line la-hair" d="M 128,214 L 133,221 M 190,214 L 185,221" />
      <g className="la-flap">
        <rect className="la-shape la-thin" x="126" y="221" width="64" height="16" />
        <text className="la-text la-sign" x="158" y="232.5" fontSize="10" textAnchor="middle">FREE*</text>
      </g>
      <g transform="translate(118,180)">
        <g className="la-tilt">
          <use href="#landing-art-vulture" />
          <rect className="la-solid" x="4.6" y="-35" width="5" height="5.2" />
          <path className="la-line la-thin" d="M 2.8,-29.6 L 11.4,-29.6" />
        </g>
      </g>
      <g transform="translate(222,139) scale(-1,1)">
        <g className="la-tilt" style={vars({ animationDelay: '-1.5s' })}><use href="#landing-art-vulture" /></g>
      </g>
    </g>
  )
}

function BankerAndReceipt() {
  return (
    <>
      <g transform="translate(220,315)">
        <g className="la-chuckle">
          <path className="la-solid" d="M -11,0 C -11,-3.5 -4,-3.5 -3,0 Z" />
          <path className="la-solid" d="M 3,0 C 4,-3.5 11,-3.5 11,0 Z" />
          <path className="la-line" d="M -6,-2 L -6,-10 M 6,-2 L 6,-10" />
          <ellipse className="la-shape" cx="0" cy="-27" rx="16" ry="18" />
          <path className="la-line la-thin" d="M -7,-43 L 0,-31 L 7,-43" />
          <circle className="la-solid" cx="0" cy="-26" r="1" />
          <circle className="la-solid" cx="0" cy="-20" r="1" />
          <circle className="la-solid" cx="0" cy="-14" r="1" />
          <path className="la-line la-hair" d="M -10,-22 Q -5,-17 0,-20" />
          <use href="#landing-art-sack" transform="translate(-24,-40)" />
          <path className="la-line" d="M -12,-38 C -20,-37 -30,-33 -31,-24" />
          <circle className="la-shape la-thin" cx="-31" cy="-23" r="2.2" />
          <path className="la-line" d="M 13,-36 L 22,-31" />
          <circle className="la-shape la-thin" cx="23" cy="-30.5" r="2.2" />
          <circle className="la-shape" cx="0" cy="-53" r="9" />
          <g className="la-hat">
            <rect className="la-solid" x="-7.5" y="-80" width="15" height="19" />
            <path className="la-line la-heavy" d="M -12,-61 L 12,-61" />
            <path className="la-line la-thin la-knock" d="M -6.5,-65 L 6.5,-65" />
          </g>
          <circle className="la-solid" cx="-3.5" cy="-55" r="1" />
          <circle className="la-shape la-thin" cx="3.8" cy="-55" r="3.2" />
          <circle className="la-solid" cx="3.8" cy="-55" r="1" />
          <path className="la-line la-hair" d="M 7,-54 Q 11,-46 8,-41" />
          <circle className="la-shape la-thin" cx="0" cy="-51" r="2.2" />
          <path className="la-line la-thin" d="M 0,-48 C -3,-50.5 -7,-50 -9,-47.5 C -10,-45 -8,-44 -7,-46 M 0,-48 C 3,-50.5 7,-50 9,-47.5 C 10,-45 8,-44 7,-46" />
          <path className="la-line la-thin" d="M -4,-44.5 Q 0,-41.5 4,-44.5" />
        </g>
      </g>
      <use href="#landing-art-strip" className="la-strip-edge" />
      <use href="#landing-art-strip" className="la-strip-paper" />
      {PRINT_OFFSETS.map((offset, i) => (
        <text key={offset} className={i ? 'la-text la-fine la-print la-print-later' : 'la-text la-fine la-print'} dy="1.9" style={vars({ animationDelay: `${i * 0.5 - (i ? 3 : 0)}s` })}>
          <textPath href="#landing-art-strip" startOffset={offset}>{FEES}</textPath>
        </text>
      ))}
    </>
  )
}

function BankCoyotes() {
  return (
    <>
      <g transform="translate(52,360) scale(0.8)">
        <g className="la-bob">
          <use href="#landing-art-sack" transform="translate(-5,-54) rotate(28)" />
          <path className="la-shape" d="M -4,-22 C -12,-22 -18,-17 -23,-8 L -19,-10.5 L -18.5,-6 L -15.5,-10 C -12.5,-15 -8,-17.5 -3,-18.5 Z" />
          <path className="la-line la-frame-a" d="M -2,-17 L -6,-9 L -3.5,0 L 3,0" />
          <path className="la-line la-frame-b" d="M -2,-17 L 1,-9 L 5,-0.5 L 11,0" />
          <path className="la-shape" d="M -1,-44 C -7,-36 -7,-25 -4,-19 C -1,-15 5,-16 6,-21 C 7,-29 6,-37 4,-44 Z" />
          <path className="la-line la-frame-a" d="M 3,-17 L 8,-9 L 9.5,0 L 16,0" />
          <path className="la-line la-frame-b" d="M 3,-17 L 0,-9 L -3,0 L 3,0" />
          <path className="la-line" d="M 3,-39 L 0,-47 L -4,-52" />
          <circle className="la-shape la-thin" cx="-5" cy="-53" r="2.2" />
          <path className="la-line la-frame-a" d="M 2,-38 L 8,-30 L 12,-28" />
          <path className="la-line la-frame-b" d="M 2,-38 L 4,-29 L 3,-25" />
          <g transform="translate(1.5,-43) rotate(-8)">
            <use href="#landing-art-head" />
            <path className="la-line" d="M 4,-11 Q 6.5,-14.5 9,-11" />
            <path className="la-line la-thin" d="M 21.5,-6 Q 16,-3.5 11.5,-6.5" />
          </g>
        </g>
        <g className="la-float"><use href="#landing-art-note" transform="translate(34,-66)" /></g>
        <g className="la-float" style={vars({ animationDelay: '-0.75s' })}><use href="#landing-art-note" transform="translate(43,-77) scale(0.8)" /></g>
      </g>
      <g transform="translate(392,360) scale(-0.8,0.8)">
        <g className="la-shiver">
          <path className="la-shape" d="M -11,-22 C -17,-21 -20,-16 -22,-11 L -18.5,-12.5 L -17.5,-9 L -15,-13 C -13.5,-15.5 -12,-17 -10.5,-18 Z" />
          <path className="la-line" d="M -2,-14 L -3,0 L 3,0 M 7,-14 L 8.5,0 L 15,0" />
          <path className="la-line la-hair" d="M -7,-9 q -1.5,2 0,4 M 13.5,-9 q 1.5,2 0,4" />
          <path className="la-shape" d="M -10,-44 C -13.5,-33 -13.5,-24 -10,-13 L 14,-13 C 17.5,-24 17.5,-33 14,-44 Z" />
          <path className="la-line la-hair" d="M -3,-43 C -5,-33 -5,-24 -3,-13 M 2,-43 L 2,-13 M 7,-43 C 9,-33 9,-24 7,-13" />
          <path className="la-line la-thin" d="M -11.8,-38 Q 2,-36 15.8,-38 M -12,-19 Q 2,-17 16,-19" />
          <path className="la-line la-thin" d="M -5,-43 L 0,-48 M 9,-43 L 4,-48" />
          <path className="la-line" d="M 12,-41 L 18,-38 L 22,-37 M 10,-39 L 16,-34 L 22,-34" />
          <g transform="translate(2,-46) rotate(14)">
            <use href="#landing-art-head" />
            <circle className="la-shape la-thin" cx="6.5" cy="-10.5" r="2.8" />
            <circle className="la-solid" cx="7.4" cy="-10.2" r="1" />
            <path className="la-line la-thin" d="M 3.5,-14.5 L 9.5,-16.8" />
            <path className="la-line la-thin" d="M 21,-6 q -2,-1.6 -4,0 q -2,1.6 -4,0" />
          </g>
        </g>
        <g className="la-sweat"><path className="la-shape la-thin" d="M -8,-71 q -3,4 0,5 q 3,-1 0,-5 Z" /></g>
        <g className="la-sweat" style={vars({ animationDelay: '-0.375s' })}><path className="la-shape la-thin" d="M -14,-63 q -2.5,3.5 0,4.5 q 2.5,-1 0,-4.5 Z" /></g>
        <path className="la-dash" d="M -7,-45 C -14,-50 -8,-56 -18,-60" />
        <g className="la-moth">
          <path className="la-shape la-hair la-frame-a" style={vars({ '--la-frame': '0.2s' })} d="M -18,-60 l -4.5,-4 l -1.5,5.5 Z M -18,-60 l 4,-4.5 l 1.5,5.5 Z" />
          <path className="la-shape la-hair la-frame-b" style={vars({ '--la-frame': '0.2s' })} d="M -18,-60 l -5,-1.5 l 0,3 Z M -18,-60 l 5,-1.5 l 0,3 Z" />
        </g>
      </g>
      <g className="la-roll">
        <path className="la-line la-hair" d="M 431,344 L 438,344 M 428,350 L 436,350 M 431,356 L 438,356" />
        <g className="la-spin">
          <circle className="la-line la-thin" cx="450" cy="350" r="9" />
          <path className="la-line la-hair" d="M 443,346 C 448,340 457,346 452,352 C 447,358 441,350 447,347 C 452,344 456,352 450,355 M 444,354 C 450,358 458,352 456,346" />
        </g>
      </g>
    </>
  )
}

function WaitingScene() {
  return (
    <>
      <g>
        <path className="la-shape" d="M 507,336 C 504,344 504,352 507,360 L 533,360 C 536,352 536,344 533,336 Z" />
        <path className="la-line la-thin" d="M 505.5,342 Q 520,344 534.5,342 M 505.5,354 Q 520,356 534.5,354" />
        <path className="la-line la-hair" d="M 513,337 L 513,359 M 520,337 L 520,359 M 527,337 L 527,359" />
      </g>
      <g transform="translate(518,335) scale(0.8)">
        <g className="la-breathe">
          <path className="la-shape" d="M -5,-1 C -11,3 -13,12 -12,24 L -9,21 L -7,25 L -5.5,20 C -5.5,12 -3.5,5 -1,1 Z" />
          <path className="la-line" d="M 2,1 L 15,1 L 16.5,31 L 23,31" />
          <path className="la-shape" d="M -2,-26 C -9,-17 -8,-5 -4,0 C -1,3 6,3 7,-1 C 8,-9 6,-18 4,-26 Z" />
          <path className="la-line" d="M 0,-1 L 13,-2 L 13.5,31 L 20,31" />
          <path className="la-line" d="M 3,-21 L 9,-12 L 14,-6" />
          <g transform="translate(1.5,-26) rotate(18)">
            <use href="#landing-art-head" />
            <path className="la-line la-thin" d="M 4,-11 L 9.5,-11" />
            <path className="la-line la-thin" d="M 4.6,-11 Q 6.8,-8.8 9,-11" />
            <path className="la-line la-thin" d="M 21,-5.5 Q 16,-7 12,-5.5" />
          </g>
          <path className="la-shape" d="M -1,-26 C -5,-17 2,-13 -1,-5 C -3,2 4,7 2,14 C 1,21 7,28 14,30 C 24,33 40,33 48,28 C 52,25 49,19 44,21 C 41,22 42,26 45,26 C 38,29 28,28 23,24 C 18,20 22,14 19,8 C 17,2 24,-2 21,-8 C 19,-14 26,-18 24,-23.5 C 18,-22 12,-20 8,-21 C 4,-22 1,-24 -1,-26 Z" />
          <path className="la-line la-hair" d="M 4,-20 C 1,-12 6,-6 4,2 M 9,-19 C 7,-11 11,-5 9,5 M 15,-19 C 14,-11 17,-5 15,4 M 20,-19 C 18,-13 21,-8 18,-2 M 7,10 C 6,17 10,23 16,27 M 13,12 C 13,18 16,22 21,26 M 26,30 C 32,31 39,30 44,28" />
        </g>
      </g>
      <g className="la-snore"><text className="la-text la-sign" x="512" y="300" fontSize="7">z</text></g>
      <g className="la-snore" style={vars({ animationDelay: '-1s' })}><text className="la-text la-sign" x="506" y="290" fontSize="9">z</text></g>
      <g className="la-snore" style={vars({ animationDelay: '-2s' })}><text className="la-text la-sign" x="500" y="280" fontSize="6">z</text></g>
      <g className="la-bob" style={vars({ '--la-bob': '3s', '--la-lift': '-2px' })}>
        <path className="la-shape" d="M 498,254 C 489,254 489,241 499,241 C 499,231 513,228 518,236 C 522,226 541,228 539,241 C 549,240 551,254 541,254 Z" />
      </g>
      <path className="la-line la-thin la-frame-a" style={vars({ '--la-frame': '0.4s' })} d="M 503,261 l -2,6 M 511,265 l -2,6 M 519,260 l -2,6 M 527,266 l -2,6 M 535,261 l -2,6 M 507,276 l -2,6 M 523,278 l -2,6 M 531,281 l -2,6" />
      <path className="la-line la-thin la-frame-b" style={vars({ '--la-frame': '0.4s' })} d="M 501,268 l -2,6 M 509,272 l -2,6 M 517,267 l -2,6 M 525,273 l -2,6 M 537,269 l -2,6 M 505,283 l -2,6 M 521,284 l -2,6 M 533,262 l -2,6" />
      <g>
        <rect className="la-shape la-thin" x="580" y="282" width="4" height="78" />
        <path className="la-shape" d="M 562,286 L 612,286 L 621,293 L 612,300 L 562,300 Z" />
        <text className="la-text la-sign" x="589" y="296.5" fontSize="9" textAnchor="middle">DEMO</text>
        <g transform="rotate(8 582 310)">
          <g className="la-swing">
            <path className="la-shape" d="M 552,303 L 600,303 L 600,316 L 552,316 L 544,309.5 Z" />
            <text className="la-text la-sign" x="574" y="313" fontSize="8.5" textAnchor="middle">BANK</text>
            <path className="la-line la-thin" d="M 548,307 C 560,313 572,305 598,312" />
          </g>
        </g>
        <path className="la-line la-hair" d="M 528,291 Q 553,299 562,297 M 528,291 Q 548,304 562,300 M 528,291 Q 548,294 562,291 M 538,293 Q 541,297 541,299 M 548,295 Q 551,298 552,301" />
        <path className="la-line la-hair la-thread" d="M 553,299 L 553,312" />
        <g className="la-dangle">
          <circle className="la-solid" cx="553" cy="313.5" r="1.6" />
          <path className="la-line la-hair" d="M 550,312 l 6,3 M 550,315 l 6,-3" />
        </g>
      </g>
      <g>
        <path className="la-shape" d="M 649,334 L 640,334 C 636,334 636,330 636,326 L 636,316 C 636,311 643,311 643,316 L 643,327 L 649,327" />
        <path className="la-shape" d="M 661,326 L 669,326 C 673,326 673,322 673,318 L 673,309 C 673,304 666,304 666,309 L 666,319 L 661,319" />
        <path className="la-shape" d="M 649,360 L 649,300 C 649,292 661,292 661,300 L 661,360 Z" />
        <path className="la-line la-hair" d="M 655,297 L 655,358" />
        <path className="la-line la-hair" d="M 647,310 l -3,-1 M 647,345 l -3,1 M 663,340 l 3,-1 M 663,306 l 3,1" />
        <circle className="la-shape la-hair" cx="655" cy="292" r="2.5" />
        <path className="la-line la-hair" d="M 655,289.5 L 655,286.5 M 652.5,290.5 L 650.5,288.5 M 657.5,290.5 L 659.5,288.5" />
      </g>
    </>
  )
}

function IssuerSignAndShack() {
  return (
    <>
      <path className="la-line" d="M 744,249 L 744,226 M 864,249 L 864,226" />
      <path className="la-line la-hair" d="M 744,246 L 864,229 M 864,246 L 744,229" />
      <rect className="la-shape la-heavy" x="722" y="190" width="164" height="36" />
      <rect className="la-line la-hair" x="726" y="194" width="156" height="28" />
      <text className="la-text la-sign" x="806" y="217" fontSize="24" textAnchor="middle" letterSpacing="6">DEMO</text>
      <g>
        <circle className="la-shape la-hair la-bulb" cx="726" cy="186.5" r="2" /><circle className="la-shape la-hair la-bulb la-odd" cx="738" cy="186.5" r="2" />
        <circle className="la-shape la-hair la-bulb" cx="750" cy="186.5" r="2" /><circle className="la-shape la-hair la-bulb la-odd" cx="762" cy="186.5" r="2" />
        <circle className="la-shape la-hair la-bulb" cx="774" cy="186.5" r="2" /><circle className="la-shape la-hair la-bulb la-odd" cx="786" cy="186.5" r="2" />
        <circle className="la-shape la-hair la-bulb" cx="798" cy="186.5" r="2" /><circle className="la-shape la-hair la-bulb la-odd" cx="810" cy="186.5" r="2" />
        <circle className="la-shape la-hair la-bulb" cx="822" cy="186.5" r="2" /><circle className="la-shape la-hair la-bulb la-odd" cx="834" cy="186.5" r="2" />
        <circle className="la-shape la-hair la-bulb" cx="846" cy="186.5" r="2" /><circle className="la-shape la-hair la-bulb la-odd" cx="858" cy="186.5" r="2" />
        <circle className="la-shape la-hair la-bulb" cx="870" cy="186.5" r="2" /><circle className="la-shape la-hair la-bulb la-odd" cx="882" cy="186.5" r="2" />
        <path className="la-line la-hair la-frame-a" style={vars({ '--la-frame': '0.6s' })} d="M 716,182 l -4,-3 M 714,190 l -5,0 M 892,182 l 4,-3 M 894,190 l 5,0" />
        <path className="la-line la-hair la-frame-b" style={vars({ '--la-frame': '0.6s' })} d="M 714,184 l -6,-4 M 715,192 l -7,1 M 894,184 l 6,-4 M 893,192 l 7,1" />
      </g>
      <rect className="la-shape" x="704" y="249" width="204" height="7" />
      <rect className="la-shape" x="712" y="256" width="188" height="104" />
      <path className="la-line la-thin" d="M 712,320 L 900,320 M 759,320 L 759,360 M 806,320 L 806,360 M 853,320 L 853,360" />
      <path className="la-line la-hair" d="M 712,360 L 759,320 M 759,320 L 806,360 M 806,360 L 853,320 M 853,320 L 900,360" />
      <text className="la-text la-sign" x="877" y="345" fontSize="7" textAnchor="middle">DEMO</text>
      <rect className="la-hatch" style={vars({ fill: 'url(#landing-art-hatch)' })} x="726" y="270" width="116" height="48" />
    </>
  )
}

function IssuerCounterAndClerk() {
  return (
    <>
      <g className="la-bob" style={vars({ '--la-bob': '0.6s', '--la-lift': '-2px' })}>
        <g className="la-wave">
          <path className="la-shape la-thin" d="M 815,305 L 810,305 C 807,305 807,303 807,300 L 807,291 C 807,287.5 811.5,287.5 811.5,291 L 811.5,300.5 L 815,300.5" />
          <path className="la-line la-hair" d="M 805.5,289 l -2,-2 M 806,286.5 l 0,-2.5" />
        </g>
        <path className="la-shape la-thin" d="M 829,301 L 833,301 C 836,301 836,299 836,296 L 836,292 C 836,288.5 831.5,288.5 831.5,292 L 831.5,297 L 829,297" />
        <path className="la-line la-hair" d="M 837.5,290 l 2,-2" />
        <path className="la-shape" d="M 815,318 L 815,292 C 815,284 829,284 829,292 L 829,318 Z" />
        <path className="la-line la-hair" d="M 822,286 L 822,284 M 817,287.5 l -1,-1.5 M 827,287.5 l 1,-1.5" />
        <circle className="la-solid" cx="819.5" cy="294.5" r="0.9" />
        <circle className="la-solid" cx="824.5" cy="294.5" r="0.9" />
        <path className="la-line la-hair" d="M 819,298.5 Q 822,301.5 825,298.5" />
        <path className="la-solid" d="M 822,306 l -4,-2.6 l 0,5.2 Z M 822,306 l 4,-2.6 l 0,5.2 Z" />
        <path className="la-line la-hair" d="M 813,296 l -2,-1 M 831,304 l 2,-1 M 813,312 l -2,1" />
      </g>
      <path className="la-shape" d="M 720,256 L 848,256 L 848,268 L 720,268 Z" />
      <path className="la-solid" d="M 736,256 L 752,256 L 752,268 L 736,268 Z M 768,256 L 784,256 L 784,268 L 768,268 Z M 800,256 L 816,256 L 816,268 L 800,268 Z M 832,256 L 848,256 L 848,268 L 832,268 Z" />
      <path className="la-shape la-thin" d="M 720,268 a 8,4.5 0 0 0 16,0 a 8,4.5 0 0 0 16,0 a 8,4.5 0 0 0 16,0 a 8,4.5 0 0 0 16,0 a 8,4.5 0 0 0 16,0 a 8,4.5 0 0 0 16,0 a 8,4.5 0 0 0 16,0 a 8,4.5 0 0 0 16,0" />
      <rect className="la-shape" x="718" y="316" width="132" height="6" />
      <rect className="la-shape la-thin" x="796" y="306" width="11" height="10" />
      <path className="la-line la-hair" d="M 798.5,309 L 804.5,309" />
      <g className="la-beep"><path className="la-line la-hair" d="M 793,297 q 2.5,2.5 0,5 M 796,295 q 4,4 0,9" /></g>
      <g className="la-pop">
        <path className="la-shape la-thin" d="M 852,262 L 906,262 L 906,292 L 850,292 L 850,262 Z" />
        <path className="la-shape la-thin" d="M 850.5,270 L 838,282 L 850.5,280" />
        <path className="la-line la-thin la-knock" d="M 850,271 L 850,279" />
        <text className="la-text" x="878" y="275" fontSize="8" textAnchor="middle">fee paid</text>
        <text className="la-text la-sign" x="878" y="286" fontSize="8" textAnchor="middle">by DEMO!</text>
      </g>
      <use href="#landing-art-crate" transform="translate(906,334)" />
      <use href="#landing-art-crate" transform="translate(938,334)" />
      <use href="#landing-art-crate" transform="translate(921,308)" />
      <text className="la-text la-fine" x="921" y="349" textAnchor="middle">ANVIL</text>
      <text className="la-text la-fine" x="953" y="349" textAnchor="middle">SPRINGS</text>
      <text className="la-text la-fine" x="936" y="323" textAnchor="middle">MAGNET</text>
    </>
  )
}

function IssuerTapAndRocket() {
  return (
    <>
      <g transform="translate(768,360) scale(0.8)">
        <g className="la-bob" style={vars({ '--la-bob': '0.4s', '--la-lift': '-2px' })}>
          <path className="la-line la-hair la-frame-a" style={vars({ '--la-frame': '0.3s' })} d="M -27,-37 q -3,4 -1,9 M -25,-46 q -4,2 -5,6" />
          <path className="la-line la-hair la-frame-b" style={vars({ '--la-frame': '0.3s' })} d="M -16,-46 q -3,-3 -7,-2 M -27,-33 q -2,3 0,6" />
          <g className="la-wag">
            <path className="la-shape" d="M -4,-22 C -12,-24 -18,-30 -21,-40 L -17.5,-37 L -15,-41 L -14,-36 C -11,-30 -7,-26 -3,-19 Z" />
          </g>
          <path className="la-line" d="M -1,-17 L -2,-3 L 2,0" />
          <path className="la-shape" d="M -1,-44 C -7,-36 -7,-25 -4,-19 C -1,-15 5,-16 6,-21 C 7,-29 6,-37 4,-44 Z" />
          <path className="la-line" d="M 3,-17 L 5,-3 L 9,0" />
          <path className="la-line" d="M 1,-38 L 6,-28 L 9,-24" />
          <g className="la-tap">
            <path className="la-line" d="M 3,-39 L 16,-52 L 27,-66" />
            <rect className="la-shape la-thin" x="25" y="-79" width="7" height="12" rx="1" />
            <path className="la-line la-hair" d="M 26.5,-70 L 30.5,-70" />
          </g>
          <g transform="translate(1.5,-43) rotate(-14)">
            <use href="#landing-art-head" />
            <path className="la-line" d="M 4,-11 Q 6.5,-14.5 9,-11" />
            <path className="la-solid" d="M 22,-6.5 Q 16.5,1 10,-5.5 Q 16,-4.5 22,-6.5 Z" />
          </g>
        </g>
      </g>
      <path className="la-dash la-march" d="M 826,140 C 796,152 766,142 770,124 C 774,106 804,114 796,134 C 788,154 758,162 752,184" />
      <g transform="translate(826,140)">
        <circle className="la-shape la-thin la-puff" r="4" />
        <circle className="la-shape la-thin la-puff" r="4" style={vars({ animationDelay: '-0.4s' })} />
        <circle className="la-shape la-thin la-puff" r="4" style={vars({ animationDelay: '-0.8s' })} />
      </g>
      <g className="la-lurch">
        <g transform="translate(872,118) rotate(-24)">
          <g className="la-rattle">
            <path className="la-solid la-frame-a" style={vars({ '--la-frame': '0.2s' })} d="M -34,-5 L -43,-6.5 L -40,-2.5 L -50,0 L -40,2.5 L -43,6.5 L -34,5 Z" />
            <path className="la-solid la-frame-b" style={vars({ '--la-frame': '0.2s' })} d="M -34,-5 L -46,-8 L -42,-3 L -57,0 L -42,3 L -46,8 L -34,5 Z" />
            <path className="la-shape" d="M -24,-8 L -38,-20 L -34,-8 Z M -24,8 L -38,20 L -34,8 Z" />
            <path className="la-shape" d="M -34,-8 L 22,-8 Q 40,-8 47,0 Q 40,8 22,8 L -34,8 Z" />
            <path className="la-line la-thin" d="M 22,-8 L 22,8" />
            <circle className="la-shape la-thin" cx="31" cy="0" r="3" />
            <text className="la-text la-sign" x="-4" y="3.2" fontSize="8.5" textAnchor="middle">DEMO</text>
            <use href="#landing-art-crate" transform="translate(-33,-27) scale(0.6)" />
            <use href="#landing-art-crate" transform="translate(-30,-41) scale(0.5)" />
            <g transform="translate(2,-8) scale(0.8)">
              <path className="la-shape" d="M -6,-2 C -14,-3 -22,-8 -31,-6 L -27,-2.5 L -31,1 L -25,1.5 C -18,3 -11,3 -5,2 Z" />
              <path className="la-shape" d="M -6,-25 C -12,-16 -9,-5 -5,0 C -1,3 5,2 6,-2 C 6,-10 2,-18 -1,-25 Z" />
              <path className="la-line" d="M 1,0 L 13,2 L 14,14 L 20,15" />
              <path className="la-line" d="M 0,-19 L 10,-12 L 16,-9" />
              <path className="la-line" d="M -2,-21 L 4,-32 L 6,-41" />
              <path className="la-line la-thin" d="M 6,-41 L 6,-56" />
              <path className="la-shape la-thin la-frame-a" style={vars({ '--la-frame': '0.4s' })} d="M 6,-56 L 20,-52 L 6,-48 Z" />
              <path className="la-shape la-thin la-frame-b" style={vars({ '--la-frame': '0.4s' })} d="M 6,-56 L 19,-55 L 6,-48 Z" />
              <g transform="translate(-3.5,-25) rotate(12)">
                <use href="#landing-art-head" />
                <path className="la-line" d="M 4,-11 Q 6.5,-14.5 9,-11" />
                <path className="la-solid" d="M 22,-6.5 Q 16.5,1 10,-5.5 Q 16,-4.5 22,-6.5 Z" />
              </g>
            </g>
          </g>
        </g>
      </g>
      <path className="la-line la-hair la-frame-a" style={vars({ '--la-frame': '0.2s' })} d="M 836,66 l -10,4 M 842,76 l -12,5 M 848,86 l -10,4" />
      <path className="la-line la-hair la-frame-b" style={vars({ '--la-frame': '0.2s' })} d="M 834,62 l -8,3 M 843,73 l -14,6 M 849,84 l -8,3" />
      <g className="la-wobble"><text className="la-text" x="912" y="74" fontSize="12" transform="rotate(-14 912 74)">wheee!</text></g>
    </>
  )
}

function ArtCaptions() {
  return (
    <g>
      <circle className="la-shape la-thin" cx="20" cy="391" r="8" />
      <text className="la-text la-num" x="20" y="394.6" textAnchor="middle">1</text>
      <text className="la-text la-caption" x="33" y="395.5">deposits his life savings</text>
      <circle className="la-shape la-thin" cx="338" cy="391" r="8" />
      <text className="la-text la-num" x="338" y="394.6" textAnchor="middle">2</text>
      <text className="la-text la-caption" x="351" y="395.5">fees on the fees</text>
      <circle className="la-shape la-thin" cx="512" cy="391" r="8" />
      <text className="la-text la-num" x="512" y="394.6" textAnchor="middle">3</text>
      <text className="la-text la-caption" x="525" y="395.5">waits 3–5 business days</text>
      <circle className="la-shape la-thin" cx="738" cy="391" r="8" />
      <text className="la-text la-num" x="738" y="394.6" textAnchor="middle">4</text>
      <text className="la-text la-caption" x="751" y="395.5">taps to pay in demoUSD</text>
      <circle className="la-shape la-thin" cx="884" cy="150" r="8" />
      <text className="la-text la-num" x="884" y="153.6" textAnchor="middle">5</text>
      <text className="la-text la-caption" x="897" y="154.5">buys</text>
      <text className="la-text la-caption" x="897" y="169.5">everything</text>
    </g>
  )
}

export function LandingArt() {
  return (
    <div className="landing-art" data-decoration aria-hidden="true">
      <svg viewBox="0 36 1000 372" aria-hidden="true" focusable="false">
        <defs>
          <ArtDefsFilters />
          <ArtDefsSymbols />
        </defs>
        <g className="la-boil">
          <SkyAndGround />
          <BankBuilding />
          <BankerAndReceipt />
          <BankCoyotes />
          <WaitingScene />
          <g>
            <IssuerSignAndShack />
            <IssuerCounterAndClerk />
          </g>
          <IssuerTapAndRocket />
        </g>
        {/* Captions, outside the boil so the lettering stays sharp. */}
        <ArtCaptions />
      </svg>
    </div>
  )
}
