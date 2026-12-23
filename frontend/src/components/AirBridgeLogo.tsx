import React from 'react';

interface LogoProps {
  className?: string;
  color?: string;
  'aria-label'?: string;
}

export const AirBridgeEmblem: React.FC<LogoProps> = ({ 
  className = "w-6 h-6", 
  color = "currentColor",
  'aria-label': ariaLabel,
}) => {
  const hasLabel = Boolean(ariaLabel?.trim());

  return (
    <svg 
      className={className} 
      viewBox="120 120 760 760" 
      fill="none" 
      xmlns="http://www.w3.org/2000/svg"
      role={hasLabel ? 'img' : undefined}
      aria-label={hasLabel ? ariaLabel : undefined}
      aria-hidden={hasLabel ? undefined : true}
      focusable="false"
    >
      {/* Left Frame */}
      <path 
        d="
          M 160 290
          C 160 245, 185 225, 225 225
          L 425 272
          C 455 278, 470 295, 470 325
          L 470 435
          C 440 448, 412 460, 385 470
          L 385 390
          C 385 370, 375 358, 355 352
          L 270 330
          C 250 325, 245 338, 245 358
          L 245 642
          C 245 662, 250 675, 270 670
          L 355 648
          C 375 642, 385 630, 385 610
          L 385 530
          C 412 520, 440 512, 470 510
          L 470 675
          C 470 705, 455 722, 425 728
          L 225 775
          C 185 775, 160 755, 160 710
          Z
        " 
        fill={color} 
      />

      {/* Right Frame (Mirrored across x=500) */}
      <path 
        d="
          M 840 290
          C 840 245, 815 225, 775 225
          L 575 272
          C 545 278, 530 295, 530 325
          L 530 435
          C 560 448, 588 460, 615 470
          L 615 390
          C 615 370, 625 358, 645 352
          L 730 330
          C 750 325, 755 338, 755 358
          L 755 642
          C 755 662, 750 675, 730 670
          L 645 648
          C 625 642, 615 630, 615 610
          L 615 530
          C 588 520, 560 512, 530 510
          L 530 675
          C 530 705, 545 722, 575 728
          L 775 775
          C 815 775, 840 755, 840 710
          Z
        " 
        fill={color} 
      />
    </svg>
  );
};
