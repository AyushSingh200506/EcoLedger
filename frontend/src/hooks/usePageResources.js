import { useCallback, useEffect, useRef, useState } from 'react';

// Keep successful sections available when another request fails. Never reuse data
// across reporting periods or apply a response after its view has changed.
export function usePageResources(key, requests) {
  const [state, setState] = useState({ key, data: {}, errors: {}, loading: true });
  const latest = useRef(requests);
  const generation = useRef(0);
  const pending = useRef(null);
  latest.current = requests;

  const reload = useCallback((force = false) => {
    if (pending.current?.key === key && !force) return pending.current.promise;
    const id = ++generation.current;
    setState(previous => ({ key, data: previous.key === key ? previous.data : {}, errors: {}, loading: true }));
    const entries = Object.entries(latest.current);
    const promise = Promise.all(entries.map(async ([name, request]) => {
      try { return [name, { value: await request() }]; }
      catch { return [name, { failed: true }]; }
    })).then(results => {
      if (generation.current !== id) return false;
      const errors = {};
      const values = {};
      for (const [name, result] of results) {
        if (result.failed) errors[name] = true;
        else values[name] = result.value;
      }
      setState(previous => ({ key, data: { ...(previous.key === key ? previous.data : {}), ...values }, errors, loading: false }));
      return Object.keys(errors).length === 0;
    }).finally(() => { if (generation.current === id) pending.current = null; });
    pending.current = { key, promise };
    return promise;
  }, [key]);

  useEffect(() => {
    reload();
    return () => { generation.current++; pending.current = null; };
  }, [reload]);

  return { ...(state.key === key ? state : { data: {}, errors: {}, loading: true }), reload };
}
