export function Mark({ size = 30 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 64 64" fill="currentColor">
      <path d="M4 9h15l11 15-8 11zM35 40l8-11 17 26H45z" />
      <path d="M45 9h15L19 55H4z" />
    </svg>
  )
}
export function Emblem() {
  return (
    <div className="emblem">
      <svg aria-hidden="true" viewBox="0 0 340 180">
        <defs>
          <linearGradient id="shine" x1="0" x2="1" y1="0" y2="1">
            <stop stopColor="#EDFFF7" />
            <stop offset=".46" stopColor="#78F3C9" />
            <stop offset="1" stopColor="#167B65" />
          </linearGradient>
          <linearGradient id="metal" x1="0" x2="0" y1="0" y2="1">
            <stop stopColor="#153934" />
            <stop offset=".6" stopColor="#0D231F" />
            <stop offset="1" stopColor="#21473F" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3, 4].map((i) => (
          <ellipse
            key={i}
            cx="170"
            cy="95"
            rx={100 + i * 21}
            ry={30 + i * 7}
            transform="rotate(-19 170 95)"
            fill="none"
            stroke="#67ebba"
            strokeWidth=".85"
            opacity={0.36 - i * 0.06}
          />
        ))}
        <g transform="translate(170,89) rotate(-16) skewY(5) scale(.88,1)">
          {[9, 7, 5, 3, 1, 0].map((i) => (
            <circle
              key={i}
              cx={i}
              cy={i * 0.65}
              r="64"
              fill={i ? '#133d33' : 'url(#metal)'}
              stroke={i ? '#428c78' : 'url(#shine)'}
              strokeWidth={i ? 1 : 3}
            />
          ))}
          <circle r="55" fill="none" stroke="#3D7E6B" />
          <path
            fill="url(#shine)"
            transform="translate(-38,-38) scale(1.19)"
            d="M4 9h15l11 15-8 11zM35 40l8-11 17 26H45zM45 9h15L19 55H4z"
          />
        </g>
        <path d="M245 90C322 44 281 22 265 22" fill="none" stroke="url(#shine)" opacity=".52" />
        {[
          [64, 66],
          [277, 109],
          [240, 23],
        ].map(([x, y]) => (
          <path
            key={x}
            transform={'translate(' + x + ' ' + y + ')'}
            d="M-6 0Q0 0 0 -7Q0 0 6 0Q0 0 0 7Q0 0 -6 0"
            fill="#98FFDA"
          />
        ))}
      </svg>
    </div>
  )
}
