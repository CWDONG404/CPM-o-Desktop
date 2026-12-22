/** Surface « pet » (fr) : textes ajoutés à la page du compagnon de bureau (pet.html). Structure imposée par zh-CN. */
import type { pet as zh } from '../zh-CN/pet';
import type { Shape } from '../zh-CN';

export const pet: Shape<typeof zh> = {
  wake: {
    armed: 'En veille · appelez-moi par mon nom',
    kwsUnavailable: 'En veille · mot de réveil inactif',
    micDenied: 'En veille · pas d\'accès au micro, mon nom ne me réveillera pas',
  },
};
