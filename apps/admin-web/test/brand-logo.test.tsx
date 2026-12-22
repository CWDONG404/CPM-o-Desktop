import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { ModelBestLogo } from '../src/components/brand/ModelBestLogo';


}

    const html = renderToStaticMarkup(<ModelBestLogo height={16.5} />);
    expect(html).toContain('height="16.5"');
  });

  });

  });
});
