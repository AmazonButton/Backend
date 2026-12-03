import 'reflect-metadata';
import assert from 'node:assert/strict';
import { MailService } from '../src/mail/mail.service';

async function runTests() {
  console.log('Running mail-delivery-improvements.spec.ts...');

  // 1. sendPasswordResetOtp sends directly without hitting queue when direct send succeeds
  {
    let enqueueCalls = 0;
    let directCalls = 0;
    const mockQueue: any = {
      registerProcessor: () => {},
      enqueueJob: async () => {
        enqueueCalls++;
        return 'job-1';
      },
    };
    const svc = new MailService(mockQueue);
    (svc as any).sendMail = async () => {
      directCalls++;
      return true;
    };

    const ok = await svc.sendPasswordResetOtp('user@gmail.com', '123456');
    assert.equal(ok, true);
    assert.equal(directCalls, 1);
    assert.equal(enqueueCalls, 0);
    console.log('✓ sendPasswordResetOtp bypasses queue on direct SMTP success');
  }

  // 2. sendPasswordResetOtp falls back to queue if direct send fails
  {
    let enqueueCalls = 0;
    const mockQueue: any = {
      registerProcessor: () => {},
      enqueueJob: async () => {
        enqueueCalls++;
        return 'job-2';
      },
    };
    const svc = new MailService(mockQueue);
    (svc as any).sendMail = async () => false;

    const ok = await svc.sendPasswordResetOtp('user@gmail.com', '654321');
    assert.equal(ok, true);
    assert.equal(enqueueCalls, 1);
    console.log('✓ sendPasswordResetOtp falls back to queue on direct failure');
  }

  // 3. enqueueMail falls back to direct send on QUEUE_UNAVAILABLE and returns 'failed' if sendMail returns false
  {
    const mockQueue: any = {
      registerProcessor: () => {},
      enqueueJob: async () => {
        throw new Error('QUEUE_UNAVAILABLE');
      },
    };
    const svc = new MailService(mockQueue);
    (svc as any).sendMail = async () => false;

    const res = await svc.enqueueMail({
      to: 'newuser@gmail.com',
      subject: 'Test',
      text: 'Hello',
      html: '<p>Hello</p>',
    });
    assert.equal(res, 'failed');

    const regOk = await svc.sendRegistrationConfirmationEmail({
      email: 'newuser@gmail.com',
      fullName: 'Test User',
      username: 'testuser',
      role: 'Khách Hàng',
    });
    assert.equal(regOk, false);
    console.log('✓ enqueueMail & sendRegistrationConfirmationEmail surface failure instead of swallowing false');
  }

  // 4. DISABLE_MAIL_WORKER=true skips worker registration and delegates sendPasswordResetOtp directly to queue
  {
    const prevFlag = process.env.DISABLE_MAIL_WORKER;
    const prevResend = process.env.RESEND_API_KEY;
    const prevBrevo = process.env.BREVO_API_KEY;
    process.env.DISABLE_MAIL_WORKER = 'true';
    delete process.env.RESEND_API_KEY;
    delete process.env.BREVO_API_KEY;
    try {
      let registered = 0;
      let enqueued = 0;
      let directCalls = 0;
      const mockQueue: any = {
        registerProcessor: () => {
          registered++;
        },
        enqueueJob: async () => {
          enqueued++;
          return 'job-delegated';
        },
      };
      const svc = new MailService(mockQueue);
      (svc as any).sendMail = async () => {
        directCalls++;
        return false;
      };
      const ok = await svc.sendPasswordResetOtp('user@gmail.com', '778899');
      assert.equal(ok, true);
      assert.equal(registered, 0);
      assert.equal(directCalls, 0);
      assert.equal(enqueued, 1);
      console.log('✓ DISABLE_MAIL_WORKER=true skips worker and delegates OTP to mail-queue without SMTP hang');
    } finally {
      if (prevFlag !== undefined) process.env.DISABLE_MAIL_WORKER = prevFlag;
      else delete process.env.DISABLE_MAIL_WORKER;
      if (prevResend !== undefined) process.env.RESEND_API_KEY = prevResend;
      if (prevBrevo !== undefined) process.env.BREVO_API_KEY = prevBrevo;
    }
  }

  console.log('All mail-delivery-improvements tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
