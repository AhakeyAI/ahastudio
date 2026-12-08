import type { ButtonHTMLAttributes } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui';

/** Icon-only button whose label shows as a Tooltip (and stays its accessible name). */
export function TipButton({ label, side = 'bottom', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; side?: 'top' | 'bottom' }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} {...props} />
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}
