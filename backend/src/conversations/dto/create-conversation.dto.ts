import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateConversationDto {
  @ApiProperty({
    example: 'Inquiry regarding refund policy and order delivery',
    description: 'Initial topic or first question for the conversation',
    required: false,
  })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsString()
  @MaxLength(4000, { message: 'Initial message cannot exceed 4000 characters' })
  initialMessage?: string;
}
