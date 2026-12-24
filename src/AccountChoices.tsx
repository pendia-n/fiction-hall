import { useEffect, useRef } from 'react';
import { choices } from './choices';
export function AccountChoices(){
  const ref=useRef<HTMLDivElement>(null);
  useEffect(()=>choices(ref.current!),[]);
  return <div ref={ref} aria-label="Signed-in accounts"/>;
}
