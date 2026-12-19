// Browser hints for the local preview; validation is performed by the real actions.
export function actionFields<T>() {
  return new Proxy({}, { get: () => new Proxy({}, { get: () => ({}) }) }) as any;
}

