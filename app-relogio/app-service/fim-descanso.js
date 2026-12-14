// Execução única: sem sensor de movimento, timers JS ou alteração da sessão.
import { vibrar } from '../page/gt/vibracao.js';

AppService({
  onInit() { vibrar('fim'); },
});
