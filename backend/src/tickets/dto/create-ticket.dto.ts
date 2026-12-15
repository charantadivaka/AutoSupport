import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { TicketPriority } from '@prisma/client';

const trimString = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateTicketDto {
  @ApiProperty({
    example: '123e4567-e89b-12d3-a456-426614174000',
    description: 'Linked conversation ID (optional)',
    required: false,
  })
  @IsOptional()
  @IsUUID('4', { message: 'conversationId must be a valid UUID' })
  conversationId?: string;

  @ApiProperty({
    example: 'Order #48291 damaged upon delivery',
    description: 'Brief headline of the support issue',
  })
  @Transform(trimString)
  @IsString()
  @IsNotEmpty({ message: 'Subject cannot be empty' })
  @Matches(/\S/, { message: 'Subject cannot be whitespace only' })
  @MaxLength(200, { message: 'Subject cannot exceed 200 characters' })
  subject: string;

  @ApiProperty({
    example:
      'The package arrived with water damage and the electronics do not turn on. Requesting immediate replacement or refund.',
    description: 'Detailed description of the customer issue',
  })
  @Transform(trimString)
  @IsString()
  @IsNotEmpty({ message: 'Description cannot be empty' })
  @Matches(/\S/, { message: 'Description cannot be whitespace only' })
  @MaxLength(4000, { message: 'Description cannot exceed 4000 characters' })
  description: string;

  @ApiProperty({
    example: 'Damaged Goods / Refund',
    description: 'Category of the request',
    required: false,
    default: 'General',
  })
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(100, { message: 'Category cannot exceed 100 characters' })
  category?: string;

  @ApiProperty({
    enum: TicketPriority,
    example: TicketPriority.HIGH,
    description: 'Ticket urgency/priority',
    required: false,
    default: TicketPriority.MEDIUM,
  })
  @IsOptional()
  @IsEnum(TicketPriority)
  priority?: TicketPriority;

  @ApiProperty({
    example: 'Customer ordered laptop that arrived damaged. Requesting replacement.',
    description: 'AI synopsis or agent summary of conversation',
    required: false,
  })
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(4000, { message: 'Conversation summary cannot exceed 4000 characters' })
  conversationSummary?: string;
}
