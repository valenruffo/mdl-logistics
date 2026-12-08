/**
 * MDL Logistics — Ingest Lambda
 * Receives shipment requests from the dashboard and queues them.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { createHash } from 'node:crypto';
import { computeAnyApprovalHash } from '../../../src/cli/gates';
import { requestFromForm } from '../../../src/ui/form';

const REGION = process.env.AWS_REGION || 'us-east-2';
const TABLE_NAME = process.env.MDL_RUN_STORE_TABLE!;
const QUEUE_URL = process.env.MDL_SHIPMENT_QUEUE_URL!;

const sqs = new SQSClient({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

interface IngestBody {
  message: string;
  form: Record<string, string>;
  modality: 'domicilio' | 'sucursal';
}

function messageFingerprint(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n').trimEnd()).digest('hex');
}

function runId(): string {
  return new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(16).slice(2, 14);
}

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let body: IngestBody;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  if (!body.message || !body.form) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing message or form' }) };
  }

  // The form is the payload: validate it with the same parser the page uses,
  // then hash the approved request, never the raw JSON spelling.
  const built = requestFromForm(body.form);
  if (!built.ok) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: 'Invalid shipment form', errors: built.errors }),
    };
  }
  const request = built.value;

  const messageHash = messageFingerprint(body.message);
  const id = runId();
  const approvalHash = computeAnyApprovalHash(request);

  // Fast feedback only: this read is not a reservation. Two submissions can
  // pass it concurrently; the worker's open-attempt transaction is the
  // authority that lets only one of them reach the create click.
  const recent = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'messageHash = :hash',
    ExpressionAttributeValues: { ':hash': messageHash },
    Limit: 1,
    ScanIndexForward: false,
  }));

  if (recent.Items && recent.Items.length > 0) {
    const latest = recent.Items[0];
    // The worker keeps the attempt at `attempted-unresolved` and writes the
    // result in the `outcome` map. Older items carry the flat status, so both
    // shapes are read. A malformed outcome fails closed as unresolved. A
    // session expiry is an outcome `not-created` plus a top-level
    // `sessionExpired` marker, so it never becomes a fourth outcome status
    // and does not block the retry.
    let effectiveStatus = latest.status;
    if (latest.outcome !== undefined && latest.outcome !== null) {
      const outcomeStatus = latest.outcome.status;
      effectiveStatus =
        outcomeStatus === 'created' || outcomeStatus === 'not-created' ? outcomeStatus : 'unknown';
    }
    if (effectiveStatus === 'attempted-unresolved' || effectiveStatus === 'unknown') {
      return {
        statusCode: 409,
        body: JSON.stringify({
          error: 'This message has an unresolved run',
          runId: latest.runId,
          status: effectiveStatus,
        }),
      };
    }
  }

  // Queue the shipment
  await sqs.send(new SendMessageCommand({
    QueueUrl: QUEUE_URL,
    MessageBody: JSON.stringify({
      runId: id,
      messageHash,
      message: body.message,
      form: body.form,
      modality: request.modality,
      approvalHash,
    }),
  }));

  return {
    statusCode: 202,
    body: JSON.stringify({
      status: 'enqueued',
      runId: id,
      message: 'Shipment queued for creation',
    }),
  };
}
