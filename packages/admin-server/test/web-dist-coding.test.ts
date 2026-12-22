    // redirect: 'manual'：/coding-front/ 必须直接 200，不能再跳（曾经跳到 /coding-front//）
    for (const pathname of ['/coding-front/', '/coding-front/?x=1', '/coding-front/coding/cs_123']) {
      const res = await fetch(`${base}${pathname}`, { headers: html, redirect: 'manual' });
    const head = await fetch(`${base}/coding-front/`, { method: 'HEAD', headers: html, redirect: 'manual' });
    const res = await fetch(`${base}/coding-front/`, { headers: html, redirect: 'manual' });
    expect((await fetch(`${base}/coding-front/`, { method: 'HEAD', headers: html, redirect: 'manual' })).status).toBe(404);
