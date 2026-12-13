import { init } from '@paralleldrive/cuid2';

const opchcuid = (fingerprint: string = 'opch', length: number = 3) => {
  const custom = init({
    length,
    fingerprint,
  });

  return custom();
};

export default opchcuid;
